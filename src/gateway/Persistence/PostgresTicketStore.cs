using System.Reflection;
using System.Security.Claims;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.WebUtilities;
using Npgsql;

namespace Devices.Gateway.Persistence;

public sealed class PostgresTicketStore : ITicketStore
{
    public const string SessionKeyClaimType = "devices_gateway_session_key";
    private const int CurrentSchemaVersion = 1;
    private readonly string connectionString;
    private readonly string migrationConnectionString;
    private readonly IDataProtector protector;

    public PostgresTicketStore(IConfiguration configuration, IDataProtectionProvider protectionProvider)
    {
        connectionString = configuration.GetConnectionString("Gateway")
            ?? throw new InvalidOperationException("ConnectionStrings:Gateway must be configured.");
        migrationConnectionString = configuration.GetConnectionString("GatewayMigrations")
            ?? throw new InvalidOperationException("ConnectionStrings:GatewayMigrations must be configured.");
        protector = protectionProvider.CreateProtector("Devices.Gateway.SessionTicket.v1");
        Migrate();
    }

    public async Task<string> StoreAsync(AuthenticationTicket ticket)
    {
        var userAccountId = ReadUserId(ticket.Principal);
        var key = WebEncoders.Base64UrlEncode(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        SetSessionKeyClaim(ticket.Principal, key);
        var expiry = ticket.Properties.ExpiresUtc ?? DateTimeOffset.UtcNow.AddHours(8);
        var encrypted = protector.Protect(TicketSerializer.Default.Serialize(ticket));
        await using var connection = await OpenAsync(CancellationToken.None);
        await using var command = new NpgsqlCommand(
            """
            INSERT INTO gateway.session_ticket (session_key, user_account_id, ticket, expires_at)
            VALUES (@key, @user_id, @ticket, @expires_at)
            """, connection);
        command.Parameters.AddWithValue("key", key);
        command.Parameters.AddWithValue("user_id", userAccountId);
        command.Parameters.AddWithValue("ticket", encrypted);
        command.Parameters.AddWithValue("expires_at", expiry);
        await command.ExecuteNonQueryAsync();
        return key;
    }

    public async Task RenewAsync(string key, AuthenticationTicket ticket)
    {
        if (!string.Equals(ticket.Principal.FindFirst(SessionKeyClaimType)?.Value, key, StringComparison.Ordinal))
            throw new InvalidOperationException("The server-side session key does not match the ticket.");
        var userAccountId = ReadUserId(ticket.Principal);
        await using var connection = await OpenAsync(CancellationToken.None);
        await using var transaction = await connection.BeginTransactionAsync();
        await using var command = new NpgsqlCommand(
            """
            SELECT ticket, user_account_id, expires_at
            FROM gateway.session_ticket
            WHERE session_key = @key
            FOR UPDATE
            """, connection, transaction);
        command.Parameters.AddWithValue("key", key);
        await using var reader = await command.ExecuteReaderAsync();
        if (!await reader.ReadAsync())
            throw new InvalidOperationException("The server-side session no longer exists.");
        var protectedTicket = reader.GetFieldValue<byte[]>(0);
        var storedUserAccountId = reader.GetGuid(1);
        var storedExpiry = reader.GetFieldValue<DateTimeOffset>(2);
        await reader.DisposeAsync();

        AuthenticationTicket? current;
        try
        {
            current = TicketSerializer.Default.Deserialize(protector.Unprotect(protectedTicket));
        }
        catch (System.Security.Cryptography.CryptographicException)
        {
            throw new InvalidOperationException("The server-side session could not be renewed.");
        }
        if (current is null ||
            storedExpiry <= DateTimeOffset.UtcNow ||
            ReadUserId(current.Principal) != userAccountId ||
            storedUserAccountId != userAccountId ||
            !string.Equals(current.Principal.FindFirst(SessionKeyClaimType)?.Value, key, StringComparison.Ordinal))
            throw new InvalidOperationException("The server-side session could not be renewed.");

        var incomingExpiry = ticket.Properties.ExpiresUtc;
        var currentIssued = current.Properties.IssuedUtc ?? DateTimeOffset.MinValue;
        var incomingIssued = ticket.Properties.IssuedUtc ?? DateTimeOffset.MinValue;
        if (incomingExpiry is { } expiry &&
            expiry > storedExpiry &&
            incomingIssued >= currentIssued)
        {
            current.Properties.IssuedUtc = ticket.Properties.IssuedUtc;
            current.Properties.ExpiresUtc = expiry;
            var encrypted = protector.Protect(TicketSerializer.Default.Serialize(current));
            await using var update = new NpgsqlCommand(
                """
                UPDATE gateway.session_ticket
                SET ticket = @ticket, expires_at = @expires_at
                WHERE session_key = @key
                """, connection, transaction);
            update.Parameters.AddWithValue("key", key);
            update.Parameters.AddWithValue("ticket", encrypted);
            update.Parameters.AddWithValue("expires_at", expiry);
            if (await update.ExecuteNonQueryAsync() != 1)
                throw new InvalidOperationException("The server-side session no longer exists.");
        }

        await transaction.CommitAsync();
    }

    public async Task<AuthenticationTicket?> RetrieveAsync(string key)
    {
        await using var connection = await OpenAsync(CancellationToken.None);
        await using var command = new NpgsqlCommand(
            "SELECT ticket, expires_at FROM gateway.session_ticket WHERE session_key = @key",
            connection);
        command.Parameters.AddWithValue("key", key);
        await using var reader = await command.ExecuteReaderAsync();
        if (!await reader.ReadAsync())
            return null;
        var protectedTicket = reader.GetFieldValue<byte[]>(0);
        var expiry = reader.GetFieldValue<DateTimeOffset>(1);
        await reader.DisposeAsync();
        if (expiry <= DateTimeOffset.UtcNow)
        {
            await RemoveAsync(key);
            return null;
        }

        try
        {
            return TicketSerializer.Default.Deserialize(protector.Unprotect(protectedTicket));
        }
        catch (System.Security.Cryptography.CryptographicException)
        {
            await RemoveAsync(key);
            return null;
        }
    }

    public async Task<bool> RefreshSessionAsync(
        string key,
        AuthenticationProperties requestProperties,
        Func<AuthenticationProperties, CancellationToken, Task<bool>> refresh,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT ticket, expires_at
            FROM gateway.session_ticket
            WHERE session_key = @key
            FOR UPDATE
            """, connection, transaction);
        command.Parameters.AddWithValue("key", key);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken))
            return false;
        var protectedTicket = reader.GetFieldValue<byte[]>(0);
        var expiry = reader.GetFieldValue<DateTimeOffset>(1);
        await reader.DisposeAsync();
        if (expiry <= DateTimeOffset.UtcNow)
            return false;

        AuthenticationTicket? ticket;
        try
        {
            ticket = TicketSerializer.Default.Deserialize(protector.Unprotect(protectedTicket));
            if (ticket is null)
                return false;
        }
        catch (System.Security.Cryptography.CryptographicException)
        {
            return false;
        }

        var previousTokens = ticket.Properties.GetTokens()
            .ToDictionary(token => token.Name, token => token.Value, StringComparer.Ordinal);
        if (!await refresh(ticket.Properties, cancellationToken))
            return false;

        var currentTokens = ticket.Properties.GetTokens()
            .ToDictionary(token => token.Name, token => token.Value, StringComparer.Ordinal);
        if (!previousTokens.OrderBy(pair => pair.Key, StringComparer.Ordinal)
                .SequenceEqual(currentTokens.OrderBy(pair => pair.Key, StringComparer.Ordinal)))
        {
            var updated = protector.Protect(TicketSerializer.Default.Serialize(ticket));
            await using var update = new NpgsqlCommand(
                """
                UPDATE gateway.session_ticket
                SET ticket = @ticket, expires_at = @expires_at
                WHERE session_key = @key
                """, connection, transaction);
            update.Parameters.AddWithValue("ticket", updated);
            update.Parameters.AddWithValue("expires_at",
                ticket.Properties.ExpiresUtc ?? DateTimeOffset.UtcNow.AddHours(8));
            update.Parameters.AddWithValue("key", key);
            if (await update.ExecuteNonQueryAsync(cancellationToken) != 1)
                return false;
        }

        requestProperties.StoreTokens(ticket.Properties.GetTokens());
        requestProperties.ExpiresUtc = ticket.Properties.ExpiresUtc;
        requestProperties.IssuedUtc = ticket.Properties.IssuedUtc;
        await transaction.CommitAsync(cancellationToken);
        return true;
    }

    public async Task RemoveAsync(string key)
    {
        await using var connection = await OpenAsync(CancellationToken.None);
        await using var command = new NpgsqlCommand(
            "DELETE FROM gateway.session_ticket WHERE session_key = @key",
            connection);
        command.Parameters.AddWithValue("key", key);
        await command.ExecuteNonQueryAsync();
    }

    public async Task<int> RevokeUserSessionsAsync(Guid userAccountId, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            "DELETE FROM gateway.session_ticket WHERE user_account_id = @id",
            connection);
        command.Parameters.AddWithValue("id", userAccountId);
        return await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public async Task<int> DeleteExpiredAsync(CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            DELETE FROM gateway.session_ticket
            WHERE id IN (
                SELECT id FROM gateway.session_ticket
                WHERE expires_at <= clock_timestamp()
                ORDER BY expires_at
                LIMIT 1000
            )
            """, connection);
        return await command.ExecuteNonQueryAsync(cancellationToken);
    }

    private async Task<NpgsqlConnection> OpenAsync(CancellationToken cancellationToken)
    {
        var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(cancellationToken);
        return connection;
    }

    private static Guid ReadUserId(ClaimsPrincipal principal)
    {
        var value = principal.FindFirst("user_account_id")?.Value;
        return Guid.TryParse(value, out var id)
            ? id
            : throw new InvalidOperationException("An authenticated session requires a synchronized account ID.");
    }

    private static void SetSessionKeyClaim(ClaimsPrincipal principal, string key)
    {
        var identity = principal.Identities.FirstOrDefault(candidate => candidate.IsAuthenticated)
            ?? throw new InvalidOperationException("A server-side session requires an authenticated identity.");
        foreach (var candidate in principal.Identities)
        {
            foreach (var existing in candidate.FindAll(SessionKeyClaimType).ToArray())
                candidate.RemoveClaim(existing);
        }
        identity.AddClaim(new Claim(SessionKeyClaimType, key));
    }

    private void Migrate()
    {
        using var connection = new NpgsqlConnection(migrationConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var check = new NpgsqlCommand(
            "SELECT to_regclass('gateway.schema_version') IS NOT NULL", connection, transaction);
        if ((bool)(check.ExecuteScalar() ?? false))
        {
            using var version = new NpgsqlCommand(
                "SELECT version FROM gateway.schema_version WHERE singleton_key = 1",
                connection, transaction);
            if (version.ExecuteScalar() is not int current || current != CurrentSchemaVersion)
                throw new InvalidOperationException("The gateway schema version is missing or incompatible.");
            transaction.Commit();
            return;
        }

        const string resourceName = "Devices.Gateway.Migrations.001_initial.sql";
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(resourceName)
            ?? throw new InvalidOperationException($"Embedded migration {resourceName} is missing.");
        using var reader = new StreamReader(stream);
        using var migration = new NpgsqlCommand(reader.ReadToEnd(), connection, transaction);
        migration.ExecuteNonQuery();
        transaction.Commit();
    }
}
