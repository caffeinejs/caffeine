package io.caffeinejs.kafkaspring;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.kafka.core.KafkaOperations;
import org.springframework.kafka.listener.DeadLetterPublishingRecoverer;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.kafka.support.JsonKafkaHeaderMapper;
import org.springframework.kafka.support.converter.MessagingMessageConverter;
import org.springframework.kafka.support.converter.RecordMessageConverter;
import org.springframework.util.backoff.FixedBackOff;

@SpringBootApplication
public class KafkaSpringApplication {
  public static void main(String[] args) {
    SpringApplication.run(KafkaSpringApplication.class, args);
  }

  /** Reads its own header class. Without this, Spring reads only the classes of the JDK. */
  @Bean
  RecordMessageConverter messageConverter() {
    var headers = new JsonKafkaHeaderMapper();
    headers.addTrustedPackages(Tenant.class.getPackageName());
    var converter = new MessagingMessageConverter();
    converter.setHeaderMapper(headers);
    return converter;
  }

  /** Sends what the listener fails on to {@code <topic>-dlt}, without a retry. */
  @Bean
  DefaultErrorHandler errorHandler(KafkaOperations<Object, Object> template) {
    return new DefaultErrorHandler(new DeadLetterPublishingRecoverer(template), new FixedBackOff(0, 0));
  }
}
