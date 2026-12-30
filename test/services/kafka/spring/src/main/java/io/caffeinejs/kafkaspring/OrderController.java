package io.caffeinejs.kafkaspring;

import io.micrometer.tracing.Tracer;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.springframework.kafka.config.ConcurrentKafkaListenerContainerFactory;
import org.springframework.kafka.core.DefaultKafkaProducerFactory;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.core.ProducerFactory;
import org.springframework.kafka.requestreply.ReplyingKafkaTemplate;
import org.springframework.kafka.support.KafkaHeaders;
import org.springframework.kafka.support.KafkaNull;
import org.springframework.messaging.support.MessageBuilder;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Lets a spec use the application's Kafka beans, and read what its listener was given. */
@RestController
class OrderController {
  private static final int TIMEOUT_SECONDS = 20;

  private final KafkaTemplate<Object, Object> template;
  private final ProducerFactory<Object, Object> producers;
  private final ConcurrentKafkaListenerContainerFactory<Object, Object> containers;
  private final OrderListener listener;
  private final Tracer tracer;

  OrderController(
      KafkaTemplate<Object, Object> template,
      ProducerFactory<Object, Object> producers,
      ConcurrentKafkaListenerContainerFactory<Object, Object> containers,
      OrderListener listener,
      Tracer tracer) {
    this.template = template;
    this.producers = producers;
    this.containers = containers;
    this.listener = listener;
    this.tracer = tracer;
  }

  record Sent(int partition, String traceID) {}

  /** Sends an order with one header of each kind an application sets. Without a body it sends a null value. */
  @PostMapping("/orders")
  Sent send(@RequestParam String topic, @RequestParam String key, @RequestBody(required = false) Order order)
      throws Exception {
    var message =
        MessageBuilder.withPayload(order == null ? KafkaNull.INSTANCE : order)
            .setHeader(KafkaHeaders.TOPIC, topic)
            .setHeader(KafkaHeaders.KEY, key)
            .setHeader("tenant", new Tenant("t1"))
            .setHeader("source", "Café Zürich")
            .setHeader("priority", 3)
            .setHeader("tags", List.of("gift", "express"))
            .setHeader("signature", new byte[] {(byte) 0xff, 0})
            .build();
    var result = template.send(message).get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
    return new Sent(result.getRecordMetadata().partition(), tracer.currentSpan().context().traceId());
  }

  /** Sends an order compressed with {@code codec}. */
  @PostMapping("/compressed")
  void sendCompressed(@RequestParam String topic, @RequestParam String codec, @RequestBody Order order)
      throws Exception {
    var compressed = new KafkaTemplate<>(producers, Map.of(ProducerConfig.COMPRESSION_TYPE_CONFIG, codec));
    try {
      compressed.send(topic, order).get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
    } finally {
      compressed.destroy();
    }
  }

  /** Writes an order in a transaction, then aborts it. */
  @PostMapping("/aborted")
  void sendAborted(@RequestParam String topic, @RequestBody Order order) throws Exception {
    var factory = new DefaultKafkaProducerFactory<>(producers.getConfigurationProperties());
    factory.setTransactionIdPrefix("caffeine-e2e-" + UUID.randomUUID());
    try (var producer = factory.createProducer()) {
      producer.beginTransaction();
      // Waits for the broker: a record still in the producer would leave nothing to abort.
      producer.send(new ProducerRecord<>(topic, order)).get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
      producer.abortTransaction();
    } finally {
      factory.destroy();
    }
  }

  /** Sends an order as a request, and answers with the reply. */
  @PostMapping("/requests")
  Object request(@RequestParam String topic, @RequestParam String replyTopic, @RequestBody Order order)
      throws Exception {
    var replies = containers.createContainer(replyTopic);
    replies.getContainerProperties().setGroupId(replyTopic);
    var requests = new ReplyingKafkaTemplate<Object, Object, Object>(producers, replies);
    requests.setDefaultReplyTimeout(Duration.ofSeconds(TIMEOUT_SECONDS));
    requests.start();
    try {
      requests.waitForAssignment(Duration.ofSeconds(TIMEOUT_SECONDS));
      return requests.sendAndReceive(new ProducerRecord<>(topic, order)).get(TIMEOUT_SECONDS, TimeUnit.SECONDS).value();
    } finally {
      requests.stop();
      requests.destroy();
    }
  }

  /** What the listener was given from {@code topic}: at least {@code count} records, or fewer after the timeout. */
  @GetMapping("/received")
  List<Received> received(@RequestParam String topic, @RequestParam int count) throws InterruptedException {
    return listener.await(topic, count, TIMEOUT_SECONDS);
  }
}
