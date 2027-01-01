# Build the program first, then the image, both in the main folder of the repository:
#   BLOOD_CPU=generic blood build -o deploy/bloodbase && docker build -f deploy/Dockerfile -t bloodbase:local .
FROM gcr.io/distroless/base-debian12:nonroot
LABEL org.opencontainers.image.source="https://github.com/been-there-done-that/bloodbase" \
      org.opencontainers.image.description="One program that answers the Supabase APIs on PostgreSQL" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY LICENSE NOTICE /
COPY --chown=nonroot:nonroot deploy/bloodbase /bloodbase
COPY --chown=nonroot:nonroot deploy/data /data
ENV BLOODBASE_LISTEN_ALL=true BLOODBASE_STORAGE_DIR=/data
WORKDIR /data
VOLUME /data
EXPOSE 8000
ENTRYPOINT ["/bloodbase"]
