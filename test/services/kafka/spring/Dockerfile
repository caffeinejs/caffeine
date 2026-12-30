FROM maven:3-eclipse-temurin-27-alpine@sha256:448f6f65f8eace79e131e98e33d314f3bb2417e3d63c5aa8a4ff2b8db5778d87 AS builder
WORKDIR /build
COPY pom.xml .
RUN mvn dependency:go-offline -B -q
COPY src ./src
RUN mvn package -DskipTests -B -q

# Not Alpine: the snappy library of the Kafka client needs glibc on x86-64.
FROM eclipse-temurin:25-jre@sha256:daac5882d913911e9e6a8636545b89fa774963a97a2f18f57825d288246ff15a
WORKDIR /app
COPY --from=builder /build/target/*.jar app.jar
EXPOSE 8082
ENTRYPOINT ["java", "-jar", "app.jar"]
