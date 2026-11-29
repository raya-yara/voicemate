# Chromium with the VoiceMate extension, on a virtual display. Debian's Chromium, because Google's own
# builds no longer load an extension from the command line.
FROM debian:trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium xvfb curl tini fonts-liberation fonts-noto-core fonts-noto-cjk ca-certificates util-linux procps \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 1000 --create-home --shell /usr/sbin/nologin browser
COPY adral-chrome-extension /opt/voicemate/extension
COPY docker/browser/start.sh docker/browser/health.sh /opt/voicemate/
# A checkout on Windows may have given the scripts CRLF line endings, which sh can't run.
RUN sed -i 's/\r$//' /opt/voicemate/*.sh && chmod 0555 /opt/voicemate/*.sh && rm -f /opt/voicemate/extension/voicemate/docker.json
USER browser
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/voicemate/start.sh"]
