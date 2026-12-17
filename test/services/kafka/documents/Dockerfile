# A Java application on Confluent's own client, for the specs that exchange records with one. Its jars come from the
# schema registry image, the one docker-compose.yml runs, so the build downloads none.
FROM confluentinc/cp-schema-registry:8.3.3@sha256:0716873acb9ba88ab1c1cd127d8d9b092ba0ed928eec1e45f5549983042484b4 AS confluent

FROM eclipse-temurin:25-jdk@sha256:a3004be8af9de358fb952d3535a3c3475d16d32430b9dff29f91a6fb8f9c8677 AS builder
WORKDIR /build
# All of it: the jars of one directory are links into the others.
COPY --from=confluent /usr/share/java /usr/share/java
COPY DocumentArchive.java .
RUN javac --release 21 -cp '/usr/share/java/schema-registry/*:/usr/share/java/kafka-serde-tools/*' -d classes DocumentArchive.java

FROM confluent
COPY --from=builder /build/classes /opt/documents
ENV CLASSPATH=/opt/documents:/usr/share/java/schema-registry/*:/usr/share/java/kafka-serde-tools/*
# It idles: a spec runs the application in it, with the topics of its run.
ENTRYPOINT ["sleep", "infinity"]
