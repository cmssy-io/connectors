FROM node:26-alpine@sha256:01355dab29982267565decbea1a3aa4a033dc5ab3452ad4df1fe412562b4bbbf
WORKDIR /app
COPY channel-connector/src/*.mjs ./channel-connector/src/
COPY worker-qa/Dockerfile worker-qa/worker.mjs worker-qa/start.sh ./worker-qa/
USER node
ENTRYPOINT ["/bin/sh", "worker-qa/start.sh"]
