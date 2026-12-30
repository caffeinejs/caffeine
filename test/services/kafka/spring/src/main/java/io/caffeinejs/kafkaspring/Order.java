package io.caffeinejs.kafkaspring;

/** The value of every record the specs exchange. The listener refuses one without a quantity. */
public record Order(String id, String note, int quantity) {}
