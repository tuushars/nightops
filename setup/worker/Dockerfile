# Supply a reviewed Linux glibc base by repository digest (with GNU coreutils).
ARG BASE
FROM ${BASE}
ARG TIRION_SHA256
COPY tirion-linux /opt/nightops/tirion
COPY user-settings.toml /opt/nightops/user-settings.toml
COPY launch /usr/local/bin/tirion
RUN printf '%s  /opt/nightops/tirion\n' "$TIRION_SHA256" | sha256sum --strict -c - && chmod 0555 /opt/nightops/tirion /usr/local/bin/tirion && chmod 0444 /opt/nightops/user-settings.toml && timeout --version
USER 65534:65534
WORKDIR /tmp
ENV HOME=/tmp
RUN /opt/nightops/tirion --version
