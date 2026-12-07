# mousa: the Bun server (which also bundles the web client on the fly), ffmpeg/ffprobe and
# yt-dlp in one image. Build and run it through the compose file:
#
#   docker compose -f deploy/compose.yaml up -d --build
#
# yt-dlp comes from its latest GitHub release at build time. YouTube changes break it every
# so often; to pick up a newer release, rebuild without the layer cache:
#
#   docker compose -f deploy/compose.yaml build --pull --no-cache
#   docker compose -f deploy/compose.yaml up -d
#
# or set MOUSA_YTDLP_AUTOUPDATE=1 so the container runs `yt-dlp -U` each time it starts.

# Pinned to an exact release. Bump it deliberately, together with a local `bun install`.
FROM oven/bun:1.4.5-alpine

# ffmpeg ships ffprobe too (conversion + tag probing). python3 runs yt-dlp's zipapp, which
# starts much faster than the self-extracting single-file build and can update itself.
# The upgrade first: the base tag's own packages (OpenSSL, zlib, busybox) lag Alpine's
# security fixes, and `apk add` leaves them as they are.
RUN apk upgrade --no-cache && apk add --no-cache ffmpeg python3

# "latest", or a release tag such as 2026.08.19 (2025.11.12 or newer: the wrapper below
# relies on --js-runtimes). The binary is checked against the release's SHA2-256SUMS and
# owned by the runtime user so `yt-dlp -U` (MOUSA_YTDLP_AUTOUPDATE=1) can replace it.
ARG YTDLP_VERSION=latest
RUN set -eux; \
    if [ "$YTDLP_VERSION" = latest ]; then \
      base=https://github.com/yt-dlp/yt-dlp/releases/latest/download; \
    else \
      base="https://github.com/yt-dlp/yt-dlp/releases/download/$YTDLP_VERSION"; \
    fi; \
    mkdir -p /opt/yt-dlp; \
    cd /opt/yt-dlp; \
    wget -qO yt-dlp "$base/yt-dlp"; \
    wget -qO SHA2-256SUMS "$base/SHA2-256SUMS"; \
    grep ' yt-dlp$' SHA2-256SUMS > yt-dlp.sha256; \
    sha256sum -c yt-dlp.sha256; \
    rm SHA2-256SUMS yt-dlp.sha256; \
    chmod 755 yt-dlp; \
    chown -R 1000:1000 /opt/yt-dlp

WORKDIR /app

# Runtime dependencies are REQUIRED: the server and the web bundle import better-auth and
# the fleet's @cloud-np/auth. .npmrc maps @cloud-np/* to GitHub Packages; bunfig.toml keeps
# bun from installing optional peers (Astro) that registry drops the "optional" mark from.
COPY package.json bun.lock .npmrc bunfig.toml ./
# The GitHub Packages read token comes from the BuildKit secret `node_auth_token`
# (deploy/compose.yaml: deploy/secrets/node_auth_token): it is appended to .npmrc for this
# install only and stripped again in the same RUN, so it never lands in an image layer.
RUN --mount=type=secret,id=node_auth_token \
    printf '\n//npm.pkg.github.com/:_authToken=%s\n' "$(cat /run/secrets/node_auth_token)" >> .npmrc \
    && BUN_INSTALL_CACHE_DIR=/tmp/bun-cache bun install --frozen-lockfile --production \
    && sed -i '/^\/\/npm.pkg.github.com\/:_authToken=/d' .npmrc \
    && rm -rf /tmp/bun-cache

COPY tsconfig.json ./
COPY server/src ./server/src
COPY server/scripts ./server/scripts
COPY web ./web
COPY deploy/docker/yt-dlp.sh /usr/local/bin/yt-dlp
COPY deploy/docker/entrypoint.sh /usr/local/bin/mousa-entrypoint
RUN chmod 755 /usr/local/bin/yt-dlp /usr/local/bin/mousa-entrypoint \
    && mkdir -p /data /music \
    && chown 1000:1000 /data /music

# NODE_ENV stays unset, as when the server is run with plain `bun`: better-auth's production
# mode can default to Secure-only cookies, which a plain-http origin cannot keep. mousa's own
# production switch is MOUSA_PRODUCTION=1, which deploy/compose.yaml sets.
ENV MOUSA_DATA_DIR=/data \
    MOUSA_MUSIC_DIR=/music \
    MOUSA_HOST=0.0.0.0 \
    MOUSA_PORT=8787

# uid/gid 1000 is the image's `bun` user (and cloud-np on the homeserver).
USER 1000:1000
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:' + (process.env.MOUSA_PORT || 8787) + '/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/mousa-entrypoint"]
CMD ["bun", "server/src/index.ts"]
