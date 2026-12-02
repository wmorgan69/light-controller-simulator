using System.Reflection;
using System.Security.Claims;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.WebUtilities;
using Npgsql;

namespace Devices.Gateway.Persistence;

public sealed partial class PostgresTicketStore : ITicketStore, IBrowserSignInStore
{
    public const string SessionKeyClaimType = "devices_gateway_session_key";
    private const int CurrentSchemaVersion = 3;
    private readonly int maxBrowserFlows;
    private readonly string connectionString;
    private readonly string migrationConnectionString;
    private readonly IDataProtector protector;
    private readonly IDataProtector flowProtector;

    public PostgresTicketStore(IConfiguration configuration, IDataProtectionProvider protectionProvider)
    {
        connectionString = configuration.GetConnectionString("Gateway")
            ?? throw new InvalidOperationException("ConnectionStrings:Gateway must be configured.");
        migrationConnectionString = configuration.GetConnectionString("GatewayMigrations")
            ?? throw new InvalidOperationException("ConnectionStrings:GatewayMigrations must be configured.");
        protector = protectionProvider.CreateProtector("Devices.Gateway.SessionTicket.v1");
        flowProtector = protectionProvider.CreateProtector("Devices.Gateway.BrowserSignIn.v1");
        maxBrowserFlows = configuration.GetValue("Security:MaxBrowserFlows", 10000);
        if (maxBrowserFlows is < 1 or > 100000)
            throw new InvalidOperationException("Security:MaxBrowserFlows must be between 1 and 100000.");
        Migrate();
    }

    public async Task<string> StoreAsync(AuthenticationTicket ticket)
    {
        if (ticket.Properties.Items.Remove(BrowserSignIn.PersistedKeyItem, out var persistedKey))
        {
            if (string.IsNullOrEmpty(persistedKey) ||
                ticket.Principal.FindFirst(SessionKeyClaimType)?.Value != persistedKey ||
                await RetrieveAsync(persistedKey) is not { } persisted ||
                ReadUserId(persisted.Principal) != ReadUserId(ticket.Principal))
                throw new InvalidOperationException("The completed sign-in session is unavailable.");
            return persistedKey;
        }
        var userAccountId = ReadUserId(ticket.Principal);
        var key = WebEncoders.Base64UrlEncode(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        SetSessionKeyClaim(ticket.Principal, key);
        var family = Guid.CreateVersion7();
        SetFamilyClaim(ticket.Principal, family);
        foreach (var identity in ticket.Principal.Identities)
        {
            foreach (var claim in identity.FindAll(SpaSessionBinding.ClaimType).ToArray())
                identity.RemoveClaim(claim);
        }
        if (!SpaSessionBinding.EnsureExpectedSession(ticket.Principal))
            throw new InvalidOperationException("A server-side session requires a valid request-binding context.");
        var expiry = ticket.Properties.ExpiresUtc ?? DateTimeOffset.UtcNow.AddHours(8);
        var encrypted = protector.Protect(TicketSerializer.Default.Serialize(ticket));
        await using var connection = await OpenAsync(CancellationToken.None);
        await using var command = new NpgsqlCommand(
            """
            INSERT INTO gateway.session_ticket (session_key, user_account_id, ticket, expires_at, session_family)
            VALUES (@key, @user_id, @ticket, @expires_at, @family)
            """, connection);
        command.Parameters.AddWithValue("key", key);
        command.Parameters.AddWithValue("user_id", userAccountId);
        command.Parameters.AddWithValue("ticket", encrypted);
        command.Parameters.AddWithValue("expires_at", expiry);
        command.Parameters.AddWithValue("family", family);
        await command.ExecuteNonQueryAsync();
        return key;
    }

    public async Task RenewAsync(string key, AuthenticationTicket ticket)
    {
        if (!await RenewExistingAsync(key, ticket))
            throw new InvalidOperationException("The server-side session no longer exists.");
    }

    public async Task RenewAsync(string key, AuthenticationTicket ticket, HttpContext context, CancellationToken cancellationToken)
    {
        if (!await RenewExistingAsync(key, ticket))
            context.Items[FencedSessionCookieManager.SuppressRenewalItem] = true;
    }

    private async Task<bool> RenewExistingAsync(string key, AuthenticationTicket ticket)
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
            return false;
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
        return true;
    }

    public async Task<AuthenticationTicket?> RetrieveAsync(string key)
    {
        await using var connection = await OpenAsync(CancellationToken.None);
        await using var transaction = await connection.BeginTransactionAsync();
        await using var command = new NpgsqlCommand(
            """
            SELECT ticket, expires_at, user_account_id, session_family
            FROM gateway.session_ticket
            WHERE session_key = @key
            FOR UPDATE
            """, connection, transaction);
        command.Parameters.AddWithValue("key", key);
        await using var reader = await command.ExecuteReaderAsync();
        if (!await reader.ReadAsync())
            return null;
        var protectedTicket = reader.GetFieldValue<byte[]>(0);
        var expiry = reader.GetFieldValue<DateTimeOffset>(1);
        var userAccountId = reader.GetGuid(2);
        var family = reader.GetGuid(3);
        await reader.DisposeAsync();
        AuthenticationTicket? ticket = null;
        try
        {
            if (expiry > DateTimeOffset.UtcNow)
                ticket = TicketSerializer.Default.Deserialize(protector.Unprotect(protectedTicket));
        }
        catch (System.Security.Cryptography.CryptographicException)
        {
            ticket = null;
        }

        var hasExpectedSession = SpaSessionBinding.TryGetExpectedSession(ticket?.Principal, out _);
        if (ticket is null ||
            !string.Equals(ticket.Principal.FindFirst(SessionKeyClaimType)?.Value, key, StringComparison.Ordinal) ||
            !Guid.TryParse(ticket.Principal.FindFirst("user_account_id")?.Value, out var claimedUserId) ||
            claimedUserId != userAccountId ||
            !SpaSessionBinding.EnsureExpectedSession(ticket.Principal))
        {
            await transaction.RollbackAsync();
            await RemoveAsync(key);
            return null;
        }

        // Persist a legacy ticket's context before releasing the row lock or exposing it to a request.
        if (!hasExpectedSession ||
            ticket.Principal.FindFirst(BrowserSignIn.FamilyClaimType)?.Value != family.ToString())
        {
            SetFamilyClaim(ticket.Principal, family);
            var encrypted = protector.Protect(TicketSerializer.Default.Serialize(ticket));
            await using var update = new NpgsqlCommand(
                "UPDATE gateway.session_ticket SET ticket = @ticket WHERE session_key = @key",
                connection, transaction);
            update.Parameters.AddWithValue("key", key);
            update.Parameters.AddWithValue("ticket", encrypted);
            if (await update.ExecuteNonQueryAsync() != 1)
                throw new InvalidOperationException("The server-side session no longer exists.");
        }
        await transaction.CommitAsync();
        return ticket;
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

    public async Task RemoveAsync(string key) =>
        _ = await DeleteSessionAsync(key, false, CancellationToken.None);

    public Task<bool> TryRevokeSessionAsync(string key, CancellationToken cancellationToken) =>
        DeleteSessionAsync(key, true, cancellationToken);

    private async Task<bool> DeleteSessionAsync(string key, bool activeOnly, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await LockSessionBrowsersAsync(connection, transaction, [key], null, cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            DELETE FROM gateway.session_ticket
            WHERE session_key = @key AND (NOT @active_only OR expires_at > clock_timestamp())
            """, connection, transaction);
        command.Parameters.AddWithValue("key", key);
        command.Parameters.AddWithValue("active_only", activeOnly);
        var deleted = await command.ExecuteNonQueryAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return deleted == 1;
    }

    public async Task<int> RevokeUserSessionsAsync(Guid userAccountId, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await LockSessionBrowsersAsync(connection, transaction, null, userAccountId, cancellationToken);
        await using var command = new NpgsqlCommand(
            "DELETE FROM gateway.session_ticket WHERE user_account_id = @id",
            connection, transaction);
        command.Parameters.AddWithValue("id", userAccountId);
        var deleted = await command.ExecuteNonQueryAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return deleted;
    }

    public async Task<int> DeleteExpiredAsync(CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        int deleted;
        await using (var transaction = await connection.BeginTransactionAsync(cancellationToken))
        {
            var keys = new List<string>();
            await using (var candidates = new NpgsqlCommand("""
                SELECT session_key FROM gateway.session_ticket
                WHERE expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 1000
                """, connection, transaction))
            await using (var reader = await candidates.ExecuteReaderAsync(cancellationToken))
                while (await reader.ReadAsync(cancellationToken)) keys.Add(reader.GetString(0));
            await LockSessionBrowsersAsync(connection, transaction, keys.ToArray(), null, cancellationToken);
            await using var command = new NpgsqlCommand("""
                DELETE FROM gateway.session_ticket
                WHERE session_key = ANY(@keys) AND expires_at <= clock_timestamp()
                """, connection, transaction);
            command.Parameters.AddWithValue("keys", keys.ToArray());
            deleted = await command.ExecuteNonQueryAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }
        await using var expireFlows = new NpgsqlCommand(
            """
            DELETE FROM gateway.browser_sign_in
            WHERE expires_at <= clock_timestamp() AND id IN (
                SELECT id FROM gateway.browser_sign_in
                WHERE expires_at <= clock_timestamp()
                ORDER BY expires_at LIMIT 1000
            )
            """, connection);
        await expireFlows.ExecuteNonQueryAsync(cancellationToken);
        await using var expireBrowsers = new NpgsqlCommand("""
            WITH expired AS (
                SELECT b.id FROM gateway.browser_session b
                WHERE b.expires_at <= clock_timestamp() AND b.current_session_key IS NULL
                    AND NOT EXISTS (SELECT 1 FROM gateway.browser_sign_in f WHERE f.browser_key = b.browser_key)
                ORDER BY b.expires_at LIMIT 1000 FOR UPDATE OF b SKIP LOCKED)
            DELETE FROM gateway.browser_session b USING expired WHERE b.id = expired.id
            """, connection);
        await expireBrowsers.ExecuteNonQueryAsync(cancellationToken);
        return deleted;
    }

    private static async Task LockSessionBrowsersAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string[]? keys, Guid? account, CancellationToken cancellationToken)
    {
        // FK deletion clears the current key: take browser locks before ticket locks everywhere.
        await using var command = new NpgsqlCommand("""
            SELECT b.id FROM gateway.browser_session b WHERE b.id IN (
                SELECT s.browser_session_id FROM gateway.session_ticket s
                WHERE (@keys IS NULL OR s.session_key = ANY(@keys))
                    AND (@account IS NULL OR s.user_account_id = @account))
            ORDER BY b.id FOR UPDATE
            """, connection, transaction);
        command.Parameters.AddWithValue("keys", NpgsqlTypes.NpgsqlDbType.Array | NpgsqlTypes.NpgsqlDbType.Text,
            (object?)keys ?? DBNull.Value);
        command.Parameters.AddWithValue("account", NpgsqlTypes.NpgsqlDbType.Uuid, (object?)account ?? DBNull.Value);
        await command.ExecuteNonQueryAsync(cancellationToken);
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

    private static void SetFamilyClaim(ClaimsPrincipal principal, Guid family)
    {
        foreach (var identity in principal.Identities)
            foreach (var claim in identity.FindAll(BrowserSignIn.FamilyClaimType).ToArray())
                identity.RemoveClaim(claim);
        principal.Identities.First(identity => identity.IsAuthenticated)
            .AddClaim(new Claim(BrowserSignIn.FamilyClaimType, family.ToString()));
    }

    private void Migrate()
    {
        using var connection = new NpgsqlConnection(migrationConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var migrationLock = new NpgsqlCommand("SELECT pg_advisory_xact_lock(72491722)", connection, transaction);
        migrationLock.ExecuteNonQuery();
        using var check = new NpgsqlCommand(
            "SELECT to_regclass('gateway.schema_version') IS NOT NULL", connection, transaction);
        if ((bool)(check.ExecuteScalar() ?? false))
        {
            using var version = new NpgsqlCommand(
                "SELECT version FROM gateway.schema_version WHERE singleton_key = 1",
                connection, transaction);
            if (version.ExecuteScalar() is not int current || current is < 1 or > CurrentSchemaVersion)
                throw new InvalidOperationException("The gateway schema version is missing or incompatible.");
            if (current == 1)
                ApplyMigration(connection, transaction, "002_browser_sign_in.sql");
            if (current < 3)
                ApplyMigration(connection, transaction, "003_browser_session.sql");
            transaction.Commit();
            return;
        }

        ApplyMigration(connection, transaction, "001_initial.sql");
        ApplyMigration(connection, transaction, "002_browser_sign_in.sql");
        ApplyMigration(connection, transaction, "003_browser_session.sql");
        transaction.Commit();
    }

    private static void ApplyMigration(NpgsqlConnection connection, NpgsqlTransaction transaction, string file)
    {
        var resourceName = $"Devices.Gateway.Migrations.{file}";
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(resourceName)
            ?? throw new InvalidOperationException($"Embedded migration {resourceName} is missing.");
        using var reader = new StreamReader(stream);
        using var migration = new NpgsqlCommand(reader.ReadToEnd(), connection, transaction);
        migration.ExecuteNonQuery();
    }
}
