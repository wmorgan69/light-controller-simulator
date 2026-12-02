using System.Security.Claims;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Npgsql;

namespace Devices.Gateway.Persistence;

public sealed partial class PostgresTicketStore
{
    public async Task BeginAsync(string browser, string generation, AuthenticationTicket request, CancellationToken cancellationToken)
    {
        request.Properties.Items.TryGetValue(HostedMfaPopup.RequestItem, out var requestId);
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        // Serialize admission across gateway replicas, not just within a process.
        await using (var admission = new NpgsqlCommand("""
            SELECT pg_advisory_xact_lock(72491723);
            """, connection, transaction))
            await admission.ExecuteNonQueryAsync(cancellationToken);
        await using (var capacity = new NpgsqlCommand("""
            SELECT EXISTS (SELECT 1 FROM gateway.browser_session WHERE browser_key = @browser)
                OR (SELECT count(*) FROM gateway.browser_session) < @maximum
            """, connection, transaction))
        {
            capacity.Parameters.AddWithValue("browser", browser);
            capacity.Parameters.AddWithValue("maximum", maxBrowserFlows);
            if (await capacity.ExecuteScalarAsync(cancellationToken) is not true)
            {
                // Reclaim only expired, idle browsers; active flows and current sessions stay fenced.
                await using var reclaim = new NpgsqlCommand("""
                    WITH expired AS (
                        SELECT b.id FROM gateway.browser_session b
                        WHERE b.expires_at <= clock_timestamp() AND b.current_session_key IS NULL
                            AND NOT EXISTS (SELECT 1 FROM gateway.browser_sign_in f
                                WHERE f.browser_key = b.browser_key AND f.expires_at > clock_timestamp())
                        ORDER BY b.expires_at LIMIT 1000 FOR UPDATE OF b SKIP LOCKED)
                    DELETE FROM gateway.browser_session b USING expired WHERE b.id = expired.id
                    """, connection, transaction);
                await reclaim.ExecuteNonQueryAsync(cancellationToken);
                if (await capacity.ExecuteScalarAsync(cancellationToken) is not true)
                {
                    await transaction.CommitAsync(cancellationToken);
                    throw new BrowserFlowCapacityException();
                }
            }
        }
        Guid browserId;
        string? currentKey;
        await using (var state = new NpgsqlCommand("""
            INSERT INTO gateway.browser_session(browser_key, expires_at)
            VALUES (@browser, clock_timestamp() +
                CASE WHEN @popup THEN interval '2 minutes' ELSE interval '10 minutes' END)
            ON CONFLICT (browser_key) DO UPDATE SET expires_at =
                CASE WHEN gateway.browser_session.current_session_key IS NULL THEN EXCLUDED.expires_at
                    ELSE clock_timestamp() + interval '30 days' END
            RETURNING id, current_session_key
            """, connection, transaction))
        {
            state.Parameters.AddWithValue("browser", browser);
            state.Parameters.AddWithValue("popup", requestId is not null);
            await using var reader = await state.ExecuteReaderAsync(cancellationToken);
            if (!await reader.ReadAsync(cancellationToken))
                throw new InvalidOperationException("The browser session could not be established.");
            browserId = reader.GetGuid(0);
            currentKey = reader.IsDBNull(1) ? null : reader.GetString(1);
        }
        // A missing session cookie can be recovered only for the existing account.
        if (currentKey is not null &&
            !request.Properties.Items.ContainsKey(Auth0OidcEvents.PreviousSessionItem))
        {
            await using var current = new NpgsqlCommand("""
                SELECT ticket, user_account_id, expires_at > clock_timestamp()
                FROM gateway.session_ticket
                WHERE session_key = @key AND browser_session_id = @browser_id
                FOR UPDATE
                """, connection, transaction);
            current.Parameters.AddWithValue("key", currentKey);
            current.Parameters.AddWithValue("browser_id", browserId);
            await using var reader = await current.ExecuteReaderAsync(cancellationToken);
            if (await reader.ReadAsync(cancellationToken) && reader.GetBoolean(2))
            {
                var storedAccount = reader.GetGuid(1);
                var ticket = TicketSerializer.Default.Deserialize(
                    protector.Unprotect(reader.GetFieldValue<byte[]>(0)));
                var account = ticket?.Principal.FindFirst("user_account_id")?.Value;
                var subject = ticket?.Principal.FindFirst("sub")?.Value;
                if (ticket?.Principal.Identity?.IsAuthenticated == true &&
                    Guid.TryParse(account, out var accountId) && accountId == storedAccount &&
                    !string.IsNullOrWhiteSpace(subject))
                {
                    request.Properties.Items[Auth0OidcEvents.PreviousSessionItem] = currentKey;
                    request.Properties.Items[Auth0OidcEvents.PreviousAccountItem] = accountId.ToString("D");
                    request.Properties.Items[Auth0OidcEvents.PreviousSubjectItem] = subject;
                    request.Properties.Items[BrowserSignIn.RecoverySessionItem] = "1";
                }
            }
        }
        await using var command = new NpgsqlCommand("""
            INSERT INTO gateway.browser_sign_in (browser_key, generation, request_id, pending_ticket, status, expires_at)
            VALUES (@browser, @generation, @request_id, @ticket, 'pending',
                clock_timestamp() + CASE WHEN @request_id IS NULL THEN interval '10 minutes' ELSE interval '2 minutes' END)
            ON CONFLICT (browser_key) DO UPDATE
            SET generation = EXCLUDED.generation, request_id = EXCLUDED.request_id,
                status = 'pending', pending_ticket = EXCLUDED.pending_ticket, expires_at = EXCLUDED.expires_at
            """, connection, transaction);
        command.Parameters.AddWithValue("browser", browser);
        command.Parameters.AddWithValue("generation", generation);
        command.Parameters.AddWithValue("request_id", NpgsqlTypes.NpgsqlDbType.Text, (object?)requestId ?? DBNull.Value);
        command.Parameters.AddWithValue("ticket", flowProtector.Protect(TicketSerializer.Default.Serialize(request)));
        await command.ExecuteNonQueryAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    }

    public async Task<bool> StageAsync(string browser, string generation, AuthenticationTicket ticket,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand("""
            UPDATE gateway.browser_sign_in SET pending_ticket = @ticket, status = 'ready'
            WHERE browser_key = @browser AND generation = @generation
                AND request_id IS NOT DISTINCT FROM @request_id AND status = 'pending' AND expires_at > clock_timestamp()
            """, connection);
        command.Parameters.AddWithValue("browser", browser);
        command.Parameters.AddWithValue("generation", generation);
        ticket.Properties.Items.TryGetValue(HostedMfaPopup.RequestItem, out var requestId);
        command.Parameters.AddWithValue("request_id", NpgsqlTypes.NpgsqlDbType.Text, (object?)requestId ?? DBNull.Value);
        command.Parameters.AddWithValue("ticket", flowProtector.Protect(TicketSerializer.Default.Serialize(ticket)));
        return await command.ExecuteNonQueryAsync(cancellationToken) == 1;
    }

    public async Task<string?> FindGenerationAsync(string browser, string requestId, ClaimsPrincipal current, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand("""
            SELECT generation, pending_ticket FROM gateway.browser_sign_in
            WHERE browser_key = @browser AND request_id = @request_id
                AND status IN ('pending', 'ready') AND expires_at > clock_timestamp()
            """, connection);
        command.Parameters.AddWithValue("browser", browser);
        command.Parameters.AddWithValue("request_id", requestId);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken) || reader.IsDBNull(1)) return null;
        var ticket = TicketSerializer.Default.Deserialize(flowProtector.Unprotect(reader.GetFieldValue<byte[]>(1)));
        if (ticket is null ||
            !ticket.Properties.Items.TryGetValue(Auth0OidcEvents.PreviousSessionItem, out var previous) ||
            previous != current.FindFirst(SessionKeyClaimType)?.Value ||
            !ticket.Properties.Items.TryGetValue(Auth0OidcEvents.PreviousAccountItem, out var account) ||
            account != current.FindFirst("user_account_id")?.Value)
            return null;
        return reader.GetString(0);
    }

    public async Task FailAsync(string browser, string generation, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand("""
            UPDATE gateway.browser_sign_in SET status = 'failed', pending_ticket = NULL
            WHERE browser_key = @browser AND generation = @generation AND status = 'pending'
            """, connection);
        command.Parameters.AddWithValue("browser", browser);
        command.Parameters.AddWithValue("generation", generation);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public async Task<AuthenticationTicket?> ConsumeAsync(string browser, string generation, string? requestId,
        ClaimsPrincipal current, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var browserLock = new NpgsqlCommand("""
            SELECT id, current_session_key FROM gateway.browser_session WHERE browser_key = @browser FOR UPDATE
            """, connection, transaction);
        browserLock.Parameters.AddWithValue("browser", browser);
        await using var state = await browserLock.ExecuteReaderAsync(cancellationToken);
        if (!await state.ReadAsync(cancellationToken)) return null;
        var browserId = state.GetGuid(0);
        var currentKey = state.IsDBNull(1) ? null : state.GetString(1);
        await state.DisposeAsync();
        await using var select = new NpgsqlCommand("""
            SELECT status, pending_ticket FROM gateway.browser_sign_in
            WHERE browser_key = @browser AND generation = @generation
                AND request_id IS NOT DISTINCT FROM @request_id AND expires_at > clock_timestamp()
            FOR UPDATE
            """, connection, transaction);
        select.Parameters.AddWithValue("browser", browser);
        select.Parameters.AddWithValue("generation", generation);
        select.Parameters.AddWithValue("request_id", NpgsqlTypes.NpgsqlDbType.Text, (object?)requestId ?? DBNull.Value);
        await using var reader = await select.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken)) return null;
        var status = reader.GetString(0);
        if (status != "ready" || reader.IsDBNull(1)) return null;
        var incoming = TicketSerializer.Default.Deserialize(flowProtector.Unprotect(reader.GetFieldValue<byte[]>(1)));
        await reader.DisposeAsync();
        if (incoming is null ||
            !incoming.Properties.Items.TryGetValue(BrowserSignIn.BrowserItem, out var ticketBrowser) || ticketBrowser != browser ||
            !incoming.Properties.Items.TryGetValue(BrowserSignIn.GenerationItem, out var ticketGeneration) || ticketGeneration != generation ||
            !Auth0OidcEvents.IsValidReplacement(incoming.Properties, incoming.Principal, current))
            return null;

        var family = Guid.CreateVersion7();
        string? retiredSessionKey = null;
        Guid? retiredSessionFamily = null;
        var recovering = incoming.Properties.Items.TryGetValue(BrowserSignIn.RecoverySessionItem, out var recovery) &&
            recovery == "1";
        if (recovering && currentKey is null) return null;
        if (incoming.Properties.Items.TryGetValue(Auth0OidcEvents.PreviousSessionItem, out var previous))
        {
            if (currentKey is not null && currentKey != previous) return null;
            if (recovering && currentKey == previous)
            {
                await using var existing = new NpgsqlCommand("""
                    SELECT session_family, user_account_id, expires_at > clock_timestamp()
                    FROM gateway.session_ticket
                    WHERE session_key = @key AND browser_session_id = @browser_id
                    FOR UPDATE
                    """, connection, transaction);
                existing.Parameters.AddWithValue("key", previous!);
                existing.Parameters.AddWithValue("browser_id", browserId);
                await using var predecessorReader = await existing.ExecuteReaderAsync(cancellationToken);
                if (!await predecessorReader.ReadAsync(cancellationToken) || !predecessorReader.GetBoolean(2))
                    return null;
                if (predecessorReader.GetGuid(1) != ReadUserId(incoming.Principal)) return null;
                retiredSessionKey = previous;
                retiredSessionFamily = predecessorReader.GetGuid(0);
            }
            else if (!recovering)
            {
                await using var revoke = new NpgsqlCommand("""
                    DELETE FROM gateway.session_ticket WHERE session_key = @key
                        AND user_account_id = @account AND expires_at > clock_timestamp()
                        AND (browser_session_id = @browser_id OR browser_session_id IS NULL)
                    RETURNING session_family
                    """, connection, transaction);
                revoke.Parameters.AddWithValue("key", previous!);
                revoke.Parameters.AddWithValue("account", ReadUserId(incoming.Principal));
                revoke.Parameters.AddWithValue("browser_id", browserId);
                if (await revoke.ExecuteScalarAsync(cancellationToken) is not Guid predecessorFamily) return null;
                family = predecessorFamily;
            }
        }
        else if (currentKey is not null)
        {
            await using var existing = new NpgsqlCommand("""
                SELECT expires_at > clock_timestamp()
                FROM gateway.session_ticket
                WHERE session_key = @key AND browser_session_id = @browser_id
                FOR UPDATE
                """, connection, transaction);
            existing.Parameters.AddWithValue("key", currentKey);
            existing.Parameters.AddWithValue("browser_id", browserId);
            if (await existing.ExecuteScalarAsync(cancellationToken) is true) return null;
        }
        if (retiredSessionKey is not null)
        {
            await using var retire = new NpgsqlCommand("""
                DELETE FROM gateway.session_ticket
                WHERE session_key = @key AND user_account_id = @account
                    AND browser_session_id = @browser_id AND session_family = @family
                    AND expires_at > clock_timestamp()
                RETURNING session_key
                """, connection, transaction);
            retire.Parameters.AddWithValue("key", retiredSessionKey);
            retire.Parameters.AddWithValue("account", ReadUserId(incoming.Principal));
            retire.Parameters.AddWithValue("browser_id", browserId);
            retire.Parameters.AddWithValue("family", retiredSessionFamily!.Value);
            if (await retire.ExecuteScalarAsync(cancellationToken) is not string) return null;
        }
        var key = BrowserSignIn.NewId();
        SetSessionKeyClaim(incoming.Principal, key);
        SetFamilyClaim(incoming.Principal, family);
        foreach (var identity in incoming.Principal.Identities)
            foreach (var claim in identity.FindAll(SpaSessionBinding.ClaimType).ToArray())
                identity.RemoveClaim(claim);
        if (!SpaSessionBinding.EnsureExpectedSession(incoming.Principal))
            throw new InvalidOperationException("The replacement session context is invalid.");
        incoming.Properties.IssuedUtc = DateTimeOffset.UtcNow;
        incoming.Properties.ExpiresUtc = DateTimeOffset.UtcNow.AddHours(8);
        incoming.Properties.Items.Remove(BrowserSignIn.RecoverySessionItem);
        await using var insert = new NpgsqlCommand("""
            INSERT INTO gateway.session_ticket (session_key, user_account_id, ticket, expires_at, browser_session_id, session_family)
            VALUES (@key, @account, @ticket, @expires, @browser_id, @family)
            """, connection, transaction);
        insert.Parameters.AddWithValue("key", key);
        insert.Parameters.AddWithValue("account", ReadUserId(incoming.Principal));
        insert.Parameters.AddWithValue("ticket", protector.Protect(TicketSerializer.Default.Serialize(incoming)));
        insert.Parameters.AddWithValue("expires", incoming.Properties.ExpiresUtc.Value);
        insert.Parameters.AddWithValue("browser_id", browserId);
        insert.Parameters.AddWithValue("family", family);
        await insert.ExecuteNonQueryAsync(cancellationToken);
        await using var consume = new NpgsqlCommand("""
            UPDATE gateway.browser_sign_in SET status = 'consumed', pending_ticket = NULL
            WHERE browser_key = @browser
            """, connection, transaction);
        consume.Parameters.AddWithValue("browser", browser);
        await consume.ExecuteNonQueryAsync(cancellationToken);
        await using var install = new NpgsqlCommand("""
            UPDATE gateway.browser_session SET current_session_key = @key,
                expires_at = clock_timestamp() + interval '30 days' WHERE id = @id
            """, connection, transaction);
        install.Parameters.AddWithValue("key", key);
        install.Parameters.AddWithValue("id", browserId);
        await install.ExecuteNonQueryAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        incoming.Properties.Items[BrowserSignIn.PersistedKeyItem] = key;
        return new AuthenticationTicket(incoming.Principal, incoming.Properties, CookieAuthenticationDefaults.AuthenticationScheme);
    }

    public async Task<bool> IsCurrentAsync(string browser, string key, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand("""
            SELECT EXISTS (
                SELECT 1 FROM gateway.browser_session b
                JOIN gateway.session_ticket s ON s.browser_session_id = b.id AND s.session_key = b.current_session_key
                WHERE b.browser_key = @browser AND s.session_key = @key AND s.expires_at > clock_timestamp())
            """, connection);
        command.Parameters.AddWithValue("browser", browser);
        command.Parameters.AddWithValue("key", key);
        return await command.ExecuteScalarAsync(cancellationToken) is true;
    }

    public async Task RevokeFailedRefreshAsync(
        string browser, string key, Guid family, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var browserLock = new NpgsqlCommand("""
            SELECT id FROM gateway.browser_session
            WHERE browser_key = @browser AND current_session_key = @key FOR UPDATE
            """, connection, transaction);
        browserLock.Parameters.AddWithValue("browser", browser);
        browserLock.Parameters.AddWithValue("key", key);
        if (await browserLock.ExecuteScalarAsync(cancellationToken) is Guid browserId)
        {
            await using var revoke = new NpgsqlCommand("""
                DELETE FROM gateway.session_ticket
                WHERE session_key = @key AND browser_session_id = @browser_id AND session_family = @family
                """, connection, transaction);
            revoke.Parameters.AddWithValue("key", key);
            revoke.Parameters.AddWithValue("browser_id", browserId);
            revoke.Parameters.AddWithValue("family", family);
            await revoke.ExecuteNonQueryAsync(cancellationToken);
        }
        await transaction.CommitAsync(cancellationToken);
    }

    public async Task<bool> LogoutAsync(string browser, ClaimsPrincipal current, CancellationToken cancellationToken)
    {
        if (current.Identity?.IsAuthenticated != true ||
            !Guid.TryParse(current.FindFirst(BrowserSignIn.FamilyClaimType)?.Value, out var family))
            return false;
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var browserLock = new NpgsqlCommand("""
            SELECT id FROM gateway.browser_session WHERE browser_key = @browser FOR UPDATE
            """, connection, transaction);
        browserLock.Parameters.AddWithValue("browser", browser);
        if (await browserLock.ExecuteScalarAsync(cancellationToken) is not Guid browserId) return false;
        await using var revoke = new NpgsqlCommand("""
            DELETE FROM gateway.session_ticket s USING gateway.browser_session b
            WHERE b.id = @browser_id AND s.session_key = b.current_session_key
                AND s.session_family = @family AND s.user_account_id = @account
            """, connection, transaction);
        revoke.Parameters.AddWithValue("browser_id", browserId);
        revoke.Parameters.AddWithValue("family", family);
        revoke.Parameters.AddWithValue("account", ReadUserId(current));
        var revoked = await revoke.ExecuteNonQueryAsync(cancellationToken) == 1;
        if (revoked)
        {
            await using var fence = new NpgsqlCommand("""
                UPDATE gateway.browser_sign_in SET status = 'failed', pending_ticket = NULL
                WHERE browser_key = @browser
                """, connection, transaction);
            fence.Parameters.AddWithValue("browser", browser);
            await fence.ExecuteNonQueryAsync(cancellationToken);
        }
        await transaction.CommitAsync(cancellationToken);
        return revoked;
    }
}
