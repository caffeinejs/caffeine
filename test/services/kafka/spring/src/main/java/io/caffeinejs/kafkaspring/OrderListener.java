package io.caffeinejs.kafkaspring;

import io.micrometer.tracing.Tracer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.messaging.handler.annotation.Headers;
import org.springframework.stereotype.Component;

/** Reads the topics the specs send to Spring, and Caffeine's dead letters of what Spring wrote. */
@Component
class OrderListener {
  private final Map<String, List<Received>> received = new HashMap<>();
  private final Tracer tracer;

  OrderListener(Tracer tracer) {
    this.tracer = tracer;
  }

  // A spec creates its topics while the application runs: the consumer looks for new ones twice a second.
  @KafkaListener(
      id = "caffeine-e2e-spring",
      topicPattern = "caffeine-e2e-to-spring-.*(?<!-dlt)|caffeine-e2e-from-spring-.*\\.DLT",
      properties = "metadata.max.age.ms=500")
  void onOrder(ConsumerRecord<String, Order> record, @Headers Map<String, Object> mapped) {
    var order = record.value();
    if (order != null && order.quantity() == 0) {
      throw new IllegalArgumentException("An order needs a quantity");
    }

    var headers = new LinkedHashMap<String, Received.HeaderValue>();
    for (var header : record.headers()) {
      var value = mapped.get(header.key());
      // `spring_json_header_types` is the mapper's own: a listener does not get it.
      if (value != null) {
        headers.put(header.key(), new Received.HeaderValue(value.getClass().getName(), value));
      }
    }
    var span = tracer.currentSpan();
    add(record.topic(), new Received(record.key(), order, headers, span == null ? null : span.context().traceId()));
  }

  private synchronized void add(String topic, Received record) {
    received.computeIfAbsent(topic, name -> new ArrayList<>()).add(record);
    notifyAll();
  }

  /** Takes what was read from {@code topic}, once that is {@code count} records or {@code seconds} have passed. */
  synchronized List<Received> await(String topic, int count, long seconds) throws InterruptedException {
    var deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
    while (received.getOrDefault(topic, List.of()).size() < count) {
      var left = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
      if (left <= 0) {
        break;
      }
      wait(left);
    }
    // A container that outlives many runs keeps none of what they read.
    var records = received.remove(topic);
    return records == null ? List.of() : records;
  }
}
