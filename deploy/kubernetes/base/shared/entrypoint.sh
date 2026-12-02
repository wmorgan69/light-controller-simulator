#!/bin/sh
set -eu

role="${1:-}"
shift || true

case "$role" in
    control)
        export ConnectionStrings__Control="Host=postgres;Database=devices;Username=control_app;Password=${CONTROL_DB_PASSWORD:?}"
        exec dotnet Devices.BuildingControl.Api.dll "$@"
        ;;
    control-init)
        export ConnectionStrings__ControlInitialization="Host=postgres;Database=devices;Username=control_migrator;Password=${CONTROL_MIGRATIONS_DB_PASSWORD:?}"
        exec dotnet Devices.BuildingControl.Api.dll "$@"
        ;;
    instrumentation)
        export ConnectionStrings__Telemetry="Host=postgres;Database=devices;Username=telemetry_app;Password=${TELEMETRY_DB_PASSWORD:?}"
        exec dotnet Devices.Instrumentation.Api.dll "$@"
        ;;
    instrumentation-init)
        export ConnectionStrings__TelemetryInitialization="Host=postgres;Database=devices;Username=telemetry_migrator;Password=${TELEMETRY_MIGRATIONS_DB_PASSWORD:?}"
        exec dotnet Devices.Instrumentation.Api.dll "$@"
        ;;
    accounts)
        export ConnectionStrings__Accounts="Host=postgres;Database=devices;Username=accounts_app;Password=${ACCOUNTS_DB_PASSWORD:?}"
        export ConnectionStrings__AccountsMigrations="Host=postgres;Database=devices;Username=accounts_migrator;Password=${ACCOUNTS_MIGRATIONS_DB_PASSWORD:?}"
        exec dotnet Devices.Accounts.Api.dll "$@"
        ;;
    gateway)
        export ConnectionStrings__Gateway="Host=postgres;Database=devices;Username=gateway_app;Password=${GATEWAY_DB_PASSWORD:?}"
        export ConnectionStrings__GatewayMigrations="Host=postgres;Database=devices;Username=gateway_migrator;Password=${GATEWAY_MIGRATIONS_DB_PASSWORD:?}"
        exec dotnet Devices.Gateway.dll "$@"
        ;;
    *)
        printf '%s\n' "Unknown application role." >&2
        exit 2
        ;;
esac
