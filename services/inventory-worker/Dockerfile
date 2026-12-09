FROM golang:1.22-alpine AS builder
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -o /inventory-worker ./cmd/worker

FROM alpine:3.20
WORKDIR /app
COPY --from=builder /inventory-worker /inventory-worker
ENTRYPOINT ["/inventory-worker"]
