FROM golang:1.22-alpine AS builder
WORKDIR /app
COPY go.mod go.sum* ./
RUN go mod download 2>/dev/null || true
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -o /hotpath-go .

FROM alpine:3.20
WORKDIR /app
COPY --from=builder /hotpath-go /usr/local/bin/hotpath-go
EXPOSE 8080
CMD ["hotpath-go"]
