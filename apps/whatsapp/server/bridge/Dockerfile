# The WhatsApp link's image, which the One App builds as the app is deployed and runs on demand (`WhatsApp.Link`).
FROM docker.io/library/golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /whatsapp-link .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /whatsapp-link /whatsapp-link
EXPOSE 8080
ENTRYPOINT ["/whatsapp-link"]
