ARG NODE_BASE_IMAGE=node:22-bookworm-slim
ARG DOTNET_SDK_BASE_IMAGE=mcr.microsoft.com/dotnet/sdk:11.0
ARG ASPNET_BASE_IMAGE=mcr.microsoft.com/dotnet/aspnet:11.0
ARG NGINX_BASE_IMAGE=nginx:1.28-alpine

FROM ${NODE_BASE_IMAGE} AS frontend-build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.tests.json vite.config.js ./
COPY src/ src/
COPY tests/ tests/
RUN npm run build

FROM ${DOTNET_SDK_BASE_IMAGE} AS build
WORKDIR /src
COPY src/ src/
COPY database/ database/
COPY --from=frontend-build /src/src/gateway/wwwroot/dist/ src/gateway/wwwroot/dist/
RUN dotnet publish src/building-control/api/Devices.BuildingControl.Web.csproj -c Release -o /out/simulator \
    && dotnet publish src/instrumentation/api/Devices.Instrumentation.Web.csproj -c Release -o /out/instrumentation \
    && dotnet publish src/accounts/api/Devices.Accounts.Api.csproj -c Release -o /out/accounts \
    && dotnet publish src/gateway/Devices.Gateway.csproj -c Release -o /out/gateway

FROM mcr.microsoft.com/dotnet/sdk:11.0 AS development
WORKDIR /workspace

FROM ${ASPNET_BASE_IMAGE} AS simulator
WORKDIR /app
COPY --from=build /out/simulator/ .
ENTRYPOINT ["dotnet", "Devices.BuildingControl.Api.dll"]

FROM ${ASPNET_BASE_IMAGE} AS instrumentation
WORKDIR /app
COPY --from=build /out/instrumentation/ .
ENTRYPOINT ["dotnet", "Devices.Instrumentation.Api.dll"]

FROM ${ASPNET_BASE_IMAGE} AS gateway
WORKDIR /app
COPY --from=build /out/gateway/ .
COPY --from=frontend-build /src/src/building-control/ui/wwwroot/ ./sites/building-control/
COPY --from=frontend-build /src/src/instrumentation/ui/wwwroot/ ./sites/instrumentation/
ENV Sites__BuildingControl=/app/sites/building-control \
    Sites__Instrumentation=/app/sites/instrumentation
ENTRYPOINT ["dotnet", "Devices.Gateway.dll"]

FROM ${ASPNET_BASE_IMAGE} AS accounts
WORKDIR /app
COPY --from=build /out/accounts/ .
ENTRYPOINT ["dotnet", "Devices.Accounts.Api.dll"]

FROM ${NGINX_BASE_IMAGE} AS proxy
COPY deploy/docker/dev/nginx-check.sh /docker-entrypoint.d/15-check-development.sh
RUN chmod 755 /docker-entrypoint.d/15-check-development.sh
