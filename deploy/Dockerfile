# Build the program first: BLOOD_CPU=generic blood build -o deploy/bloodbase
FROM gcr.io/distroless/base-debian12:nonroot
COPY --chown=nonroot:nonroot bloodbase /bloodbase
COPY --chown=nonroot:nonroot data /data
ENV BLOODBASE_LISTEN_ALL=true BLOODBASE_STORAGE_DIR=/data
WORKDIR /data
VOLUME /data
EXPOSE 8000
ENTRYPOINT ["/bloodbase"]
