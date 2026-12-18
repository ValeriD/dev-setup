# Digest-pinned multi-stage build for egress-proxy (ADR-0006).
# Final image is distroless/static:nonroot (~8 MB total, CA certs included, zero shell).

FROM golang:1.23.4-bookworm@sha256:95db116434e3f21a2a15600ffc7169bf380c6bfd021b154d106fcb346721c277 AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/egress-proxy .

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /out/egress-proxy /egress-proxy
EXPOSE 3128 8080
HEALTHCHECK --interval=2s --timeout=2s --start-period=2s --retries=5 CMD ["/egress-proxy", "--healthcheck"]
ENTRYPOINT ["/egress-proxy"]
