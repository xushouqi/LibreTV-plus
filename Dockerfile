# ---- 构建阶段 ----
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY . .
ENV DOCKER_BUILD=1
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# ---- 运行阶段 ----
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=8080
ENV HOSTNAME=0.0.0.0

# 非 root 用户
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs

# 媒体库按需转码（方案 C）：ffprobe 探测编码 + ffmpeg 转 H.264/AAC（libx264 在 Alpine 的 ffmpeg 包内）
RUN apk add --no-cache ffmpeg

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# 媒体库入库：TrueNAS 上容器以 apps 用户 568:568 运行（宿主 /mnt/nas/media 属主亦为 568:568）。
# 这里把 /app 归属改为 568，配合 compose 的 `user: "568:568"` 即可读写挂载卷；
# 未指定 user 时仍由下方 USER nextjs 运行（nextjs 对 /app 保持只读可运行）。
RUN chown -R 568:568 /app

USER nextjs

EXPOSE 8080
CMD ["node", "server.js"]
