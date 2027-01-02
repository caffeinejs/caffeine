package io.caffeinejs.kafkaspring;

import java.util.Map;

/** What the listener was given for one record, with the trace it ran in. */
public record Received(String key, Order value, Map<String, HeaderValue> headers, String traceID) {
  /** A header as Spring mapped it. JSON has no bytes, so the class says what {@code value} was. */
  public record HeaderValue(String type, Object value) {}
}
