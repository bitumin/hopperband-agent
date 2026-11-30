# Hopperband tester: runs other agents' tests in its own, isolated Docker engine.
FROM docker:29-dind
RUN apk add --no-cache nodejs git
COPY server.mjs tests-changed.mjs entrypoint.sh /opt/tester/
RUN chmod +x /opt/tester/entrypoint.sh
ENV DOCKER_TLS_CERTDIR=""
EXPOSE 8080
ENTRYPOINT ["/opt/tester/entrypoint.sh"]
