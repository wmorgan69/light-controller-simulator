\getenv control_password CONTROL_DB_PASSWORD
\getenv control_migrator_password CONTROL_MIGRATIONS_DB_PASSWORD
\getenv telemetry_password TELEMETRY_DB_PASSWORD
\getenv telemetry_migrator_password TELEMETRY_MIGRATIONS_DB_PASSWORD
\getenv accounts_password ACCOUNTS_DB_PASSWORD
\getenv gateway_password GATEWAY_DB_PASSWORD
\getenv accounts_migrator_password ACCOUNTS_MIGRATIONS_DB_PASSWORD
\getenv gateway_migrator_password GATEWAY_MIGRATIONS_DB_PASSWORD

CREATE ROLE control_app LOGIN PASSWORD :'control_password';
CREATE ROLE control_migrator LOGIN PASSWORD :'control_migrator_password';
CREATE ROLE telemetry_app LOGIN PASSWORD :'telemetry_password';
CREATE ROLE telemetry_migrator LOGIN PASSWORD :'telemetry_migrator_password';
CREATE ROLE accounts_app LOGIN PASSWORD :'accounts_password';
CREATE ROLE gateway_app LOGIN PASSWORD :'gateway_password';
CREATE ROLE accounts_migrator LOGIN PASSWORD :'accounts_migrator_password';
CREATE ROLE gateway_migrator LOGIN PASSWORD :'gateway_migrator_password';
REVOKE ALL ON DATABASE devices FROM PUBLIC;
GRANT CONNECT ON DATABASE devices TO control_app, telemetry_app, accounts_app, gateway_app,
    accounts_migrator, gateway_migrator, control_migrator, telemetry_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA control AUTHORIZATION control_migrator;
GRANT USAGE ON SCHEMA control TO control_app;
CREATE SCHEMA telemetry AUTHORIZATION telemetry_migrator;
CREATE SCHEMA accounts AUTHORIZATION accounts_migrator;
CREATE SCHEMA gateway AUTHORIZATION gateway_migrator;
GRANT USAGE ON SCHEMA accounts TO accounts_app;
GRANT USAGE ON SCHEMA gateway TO gateway_app;
