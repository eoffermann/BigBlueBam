# Passthrough image so MinIO can be deployed on Railway using the same
# config-as-code flow as our app services. Railway needs a Dockerfile; this
# one just re-exports the upstream image with the server command baked in.
#
# Volume: mount a Railway volume at /data in the dashboard.
# Env vars (set in dashboard): MINIO_ROOT_USER, MINIO_ROOT_PASSWORD.
#
# #476: upstream minio/minio is no longer pullable. This is the same pinned
# reference docker-compose.yml runs (scripts/lib/minio-image-pinned.test.mjs).
FROM pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372

EXPOSE 9000 9001

# --console-address opens the admin UI on :9001. The data port is :9000.
CMD ["server", "/data", "--console-address", ":9001"]
