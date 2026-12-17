import io.confluent.kafka.serializers.KafkaAvroDeserializer;
import io.confluent.kafka.serializers.KafkaAvroSerializer;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

/**
 * Archives documents whose whole Avro schema is {@code bytes}: reads {@code count} of them, and answers each with a
 * receipt that has the same key and headers, and the document's SHA-256 as its value, in a {@code bytes} schema too.
 *
 * <p>Usage: {@code DocumentArchive <documents topic> <receipts topic> <count>}. Fails when it still waits for a document
 * after 60 seconds, which it checks between two polls.
 */
public final class DocumentArchive {
  private static final String BROKER = "kafka:9098";
  private static final String SCHEMA_REGISTRY = "http://schema-registry:8081";
  private static final Duration DEADLINE = Duration.ofSeconds(60);

  public static void main(String[] args) throws Exception {
    var documents = args[0];
    var receipts = args[1];
    var count = Integer.parseInt(args[2]);

    Map<String, Object> consuming =
        Map.of(
            ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, BROKER,
            ConsumerConfig.GROUP_ID_CONFIG, "java-" + documents,
            ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest",
            ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false,
            ConsumerConfig.ALLOW_AUTO_CREATE_TOPICS_CONFIG, false,
            ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class,
            ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, KafkaAvroDeserializer.class,
            "schema.registry.url", SCHEMA_REGISTRY);
    Map<String, Object> producing =
        Map.of(
            ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, BROKER,
            ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class,
            ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, KafkaAvroSerializer.class,
            "schema.registry.url", SCHEMA_REGISTRY);

    var started = System.nanoTime();
    try (var consumer = new KafkaConsumer<String, byte[]>(consuming);
        var producer = new KafkaProducer<String, byte[]>(producing)) {
      consumer.subscribe(List.of(documents));

      var archived = 0;
      while (archived < count) {
        if (System.nanoTime() - started > DEADLINE.toNanos()) {
          throw new IllegalStateException("Archived " + archived + " of " + count + " documents");
        }
        for (var document : consumer.poll(Duration.ofMillis(500))) {
          var digest = MessageDigest.getInstance("SHA-256").digest(document.value());
          producer
              .send(new ProducerRecord<>(receipts, null, document.key(), digest, document.headers()))
              .get();
          archived++;
        }
        consumer.commitSync();
      }
    }
  }
}
