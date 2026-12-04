using System.Reflection;
using System.Security.Claims;
using Devices.Accounts.Api.Models;
using Devices.Security;
using Npgsql;

namespace Devices.Accounts.Api.Persistence;

public enum InvitationResendResult
{
    Requested,
    NotFound,
    NotPending,
    Incomplete,
    RateLimited
}

public sealed class AccountsStore
{
    private const int CurrentSchemaVersion = 1;
    private readonly string connectionString;
    private readonly string migrationConnectionString;

    public AccountsStore(IConfiguration configuration)
    {
        connectionString = configuration.GetConnectionString("Accounts")
            ?? throw new InvalidOperationException("ConnectionStrings:Accounts must be configured.");
        migrationConnectionString = configuration.GetConnectionString("AccountsMigrations")
            ?? throw new InvalidOperationException("ConnectionStrings:AccountsMigrations must be configured.");
        Migrate();
    }

    public async Task<AccountRecord?> SynchronizeAsync(
        ClaimsPrincipal principal,
        string correlationId,
        CancellationToken cancellationToken)
    {
        var issuer = principal.FindFirst("iss")?.Value;
        var subject = principal.FindFirst("sub")?.Value;
        var account = string.IsNullOrWhiteSpace(issuer) || string.IsNullOrWhiteSpace(subject)
            ? null
            : await FindByIdentityAsync(issuer, subject, cancellationToken);
        return account is null
            ? await SynchronizeCoreAsync(principal, correlationId, null, cancellationToken)
            : await UnderRevocationLockAsync(account.Id,
                ct => SynchronizeCoreAsync(principal, correlationId, account.Id, ct), cancellationToken);
    }

    private async Task<AccountRecord?> SynchronizeCoreAsync(
        ClaimsPrincipal principal,
        string correlationId,
        Guid? expectedAccountId,
        CancellationToken cancellationToken)
    {
        var issuer = principal.FindFirst("iss")?.Value;
        var subject = principal.FindFirst("sub")?.Value;
        if (string.IsNullOrWhiteSpace(issuer) || string.IsNullOrWhiteSpace(subject))
        {
            await RecordRejectedSyncAsync(issuer ?? "unknown", subject ?? "unknown", correlationId, cancellationToken);
            return null;
        }

        var requiresMfa = principal.FindAll(PermissionAuthorization.PermissionClaim)
            .Any(claim => claim.Value is "accounts:admin" or "building:edit");
        if (requiresMfa && !PermissionAuthorization.HasMfaAuthentication(principal))
        {
            await RecordRejectedSyncAsync(issuer, subject, correlationId, cancellationToken);
            return null;
        }

        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT a.id, a.name, a.email, a.email_verified, a.status, a.last_login_at,
                   a.created_at, a.invitation_email_sent_at
            FROM accounts.user_identity i
            JOIN accounts.user_account a ON a.id = i.user_account_id
            WHERE i.issuer = @issuer AND i.subject = @subject
            FOR UPDATE OF a
            """, connection, transaction);
        command.Parameters.AddWithValue("issuer", issuer);
        command.Parameters.AddWithValue("subject", subject);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken))
        {
            await reader.DisposeAsync();
            await RecordAuditAsync(connection, transaction, null, subject, "sign_in.sync", "user", null,
                "rejected_unknown_identity", correlationId, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return null;
        }

        var user = ReadAccount(reader);
        await reader.DisposeAsync();
        if (user.Id != expectedAccountId)
        {
            await RecordAuditAsync(connection, transaction, null, subject, "sign_in.sync", "user", null,
                "rejected_unknown_identity", correlationId, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return null;
        }
        if (user.Status == "disabled")
        {
            await RecordAuditAsync(connection, transaction, user.Id, subject, "sign_in.sync", "user",
                user.Id.ToString(), "rejected_disabled", correlationId, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return null;
        }

        var name = principal.FindFirst("name")?.Value;
        var email = principal.FindFirst("email")?.Value;
        var verificationValue = principal.FindFirst("https://devices.example/email_verified")?.Value
            ?? principal.FindFirst("email_verified")?.Value;
        bool? emailVerified = bool.TryParse(verificationValue, out var verified)
            ? verified
            : null;

        await using (var update = new NpgsqlCommand(
            """
            UPDATE accounts.user_account
            SET name = COALESCE(NULLIF(@name, ''), name),
                email = COALESCE(NULLIF(@email, ''), email),
                email_verified = CASE
                    WHEN NULLIF(@email, '') IS NOT NULL AND NULLIF(@email, '') IS DISTINCT FROM email
                        THEN COALESCE(@email_verified, FALSE)
                    ELSE COALESCE(@email_verified, email_verified)
                END,
                status = 'active',
                last_login_at = clock_timestamp()
            WHERE id = @id
            """, connection, transaction))
        {
            update.Parameters.AddWithValue("name", name ?? "");
            update.Parameters.AddWithValue("email", email ?? "");
            update.Parameters.Add("email_verified", NpgsqlTypes.NpgsqlDbType.Boolean).Value =
                (object?)emailVerified ?? DBNull.Value;
            update.Parameters.AddWithValue("id", user.Id);
            await update.ExecuteNonQueryAsync(cancellationToken);
        }

        await using (var updateIdentity = new NpgsqlCommand(
            """
            UPDATE accounts.user_identity
            SET last_login_at = clock_timestamp()
            WHERE issuer = @issuer AND subject = @subject
            """, connection, transaction))
        {
            updateIdentity.Parameters.AddWithValue("issuer", issuer);
            updateIdentity.Parameters.AddWithValue("subject", subject);
            await updateIdentity.ExecuteNonQueryAsync(cancellationToken);
        }

        await RecordAuditAsync(connection, transaction, user.Id, subject, "sign_in.sync", "user",
            user.Id.ToString(), "succeeded", correlationId, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return await FindByIdentityAsync(issuer, subject, cancellationToken);
    }

    public async Task<AccountRecord?> FindByIdentityAsync(
        string issuer,
        string subject,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT a.id, a.name, a.email, a.email_verified, a.status, a.last_login_at,
                   a.created_at, a.invitation_email_sent_at
            FROM accounts.user_identity i
            JOIN accounts.user_account a ON a.id = i.user_account_id
            WHERE i.issuer = @issuer AND i.subject = @subject
            """, connection);
        command.Parameters.AddWithValue("issuer", issuer);
        command.Parameters.AddWithValue("subject", subject);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        return await reader.ReadAsync(cancellationToken) ? ReadAccount(reader) : null;
    }

    public async Task<AccountRecord?> FindByUserIdAsync(Guid userId, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT id, name, email, email_verified, status, last_login_at,
                   created_at, invitation_email_sent_at
            FROM accounts.user_account
            WHERE id = @id
            """, connection);
        command.Parameters.AddWithValue("id", userId);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        return await reader.ReadAsync(cancellationToken) ? ReadAccount(reader) : null;
    }

    public async Task<string?> FindAuth0SubjectAsync(
        Guid userId,
        string issuer,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT subject
            FROM accounts.user_identity
            WHERE user_account_id = @id AND issuer = @issuer
            """, connection);
        command.Parameters.AddWithValue("id", userId);
        command.Parameters.AddWithValue("issuer", issuer);
        return await command.ExecuteScalarAsync(cancellationToken) as string;
    }

    public async Task<AccountRecord> BeginInvitationAsync(
        string name,
        string email,
        string actorSubject,
        string correlationId,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using (var insert = new NpgsqlCommand(
            """
            INSERT INTO accounts.user_account (name, email, status)
            VALUES (@name, @email, 'invited')
            ON CONFLICT DO NOTHING
            """, connection, transaction))
        {
            insert.Parameters.AddWithValue("name", name.Trim());
            insert.Parameters.AddWithValue("email", email.Trim());
            await insert.ExecuteNonQueryAsync(cancellationToken);
        }

        AccountRecord? account;
        await using (var find = new NpgsqlCommand(
            """
            SELECT id, name, email, email_verified, status, last_login_at,
                   created_at, invitation_email_sent_at
            FROM accounts.user_account
            WHERE lower(email) = lower(@email)
            FOR UPDATE
            """, connection, transaction))
        {
            find.Parameters.AddWithValue("email", email.Trim());
            await using var reader = await find.ExecuteReaderAsync(cancellationToken);
            account = await reader.ReadAsync(cancellationToken) ? ReadAccount(reader) : null;
        }

        if (account is null || account.Status != "invited")
        {
            await transaction.RollbackAsync(cancellationToken);
            throw new InvalidOperationException("An account with this email cannot be invited.");
        }

        await using (var update = new NpgsqlCommand(
            "UPDATE accounts.user_account SET name = @name WHERE id = @id",
            connection, transaction))
        {
            update.Parameters.AddWithValue("name", name.Trim());
            update.Parameters.AddWithValue("id", account.Id);
            await update.ExecuteNonQueryAsync(cancellationToken);
        }

        await RecordAuditAsync(connection, transaction, null, actorSubject, "account.invitation",
            "user", account.Id.ToString(), "requested", correlationId, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return account with { Name = name.Trim() };
    }

    public async Task<AccountRecord> BeginProvisioningAsync(
        string email,
        string actorSubject,
        string correlationId,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        Guid? insertedId;
        await using (var insert = new NpgsqlCommand(
            """
            INSERT INTO accounts.user_account (name, email, status)
            VALUES (@email, @email, 'invited')
            ON CONFLICT DO NOTHING
            RETURNING id
            """, connection, transaction))
        {
            insert.Parameters.AddWithValue("email", email);
            insertedId = await insert.ExecuteScalarAsync(cancellationToken) as Guid?;
        }

        AccountRecord? account;
        await using (var find = new NpgsqlCommand(
            """
            SELECT id, name, email, email_verified, status, last_login_at,
                   created_at, invitation_email_sent_at
            FROM accounts.user_account
            WHERE lower(email) = lower(@email)
            FOR UPDATE
            """, connection, transaction))
        {
            find.Parameters.AddWithValue("email", email);
            await using var reader = await find.ExecuteReaderAsync(cancellationToken);
            account = await reader.ReadAsync(cancellationToken) ? ReadAccount(reader) : null;
        }

        if (account is null)
            throw new InvalidOperationException("The account could not be provisioned.");
        if (insertedId is not null)
            await RecordAuditAsync(connection, transaction, null, actorSubject, "account.invitation",
                "user", account.Id.ToString(), "requested", correlationId, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return account;
    }

    public async Task LinkIdentityAsync(
        Guid userId,
        string issuer,
        string subject,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            INSERT INTO accounts.user_identity (user_account_id, issuer, subject)
            VALUES (@user_id, @issuer, @subject)
            ON CONFLICT (issuer, subject) DO NOTHING
            """, connection);
        command.Parameters.AddWithValue("user_id", userId);
        command.Parameters.AddWithValue("issuer", issuer);
        command.Parameters.AddWithValue("subject", subject);
        await command.ExecuteNonQueryAsync(cancellationToken);

        await using var verify = new NpgsqlCommand(
            """
            SELECT user_account_id
            FROM accounts.user_identity
            WHERE issuer = @issuer AND subject = @subject
            """, connection);
        verify.Parameters.AddWithValue("issuer", issuer);
        verify.Parameters.AddWithValue("subject", subject);
        var linkedAccount = await verify.ExecuteScalarAsync(cancellationToken);
        if (linkedAccount is not Guid linkedId || linkedId != userId)
            throw new InvalidOperationException("The identity is already linked to another account.");
    }

    public async Task MarkInvitationEmailSentAsync(Guid userId, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            UPDATE accounts.user_account
            SET invitation_email_sent_at = COALESCE(invitation_email_sent_at, clock_timestamp())
            WHERE id = @id AND status = 'invited'
            """, connection);
        command.Parameters.AddWithValue("id", userId);
        if (await command.ExecuteNonQueryAsync(cancellationToken) != 1)
            throw new InvalidOperationException("The account invitation is no longer pending.");
    }

    // Call while holding the per-user revocation lock, including the subsequent provider call.
    public async Task<(InvitationResendResult Result, string? Email)> ReserveInvitationResendAsync(
        Guid userId,
        string issuer,
        string actorSubject,
        string correlationId,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var find = new NpgsqlCommand(
            """
            SELECT a.email, a.status, a.invitation_email_sent_at IS NOT NULL,
                   EXISTS (SELECT 1 FROM accounts.user_identity i
                           WHERE i.user_account_id = a.id AND i.issuer = @issuer),
                   a.invitation_email_sent_at > clock_timestamp() - interval '60 seconds'
                       OR EXISTS (
                           SELECT 1 FROM accounts.audit_event e
                           WHERE e.target_type = 'user' AND e.target_id = @target_id
                             AND e.action = 'account.invitation_resend'
                             AND e.occurred_at > clock_timestamp() - interval '60 seconds'
                       )
            FROM accounts.user_account a
            WHERE a.id = @id
            FOR UPDATE OF a
            """, connection, transaction);
        find.Parameters.AddWithValue("id", userId);
        find.Parameters.AddWithValue("target_id", userId.ToString());
        find.Parameters.AddWithValue("issuer", issuer);
        await using var reader = await find.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken))
            return (InvitationResendResult.NotFound, null);
        var email = reader.GetString(0);
        var status = reader.GetString(1);
        var completed = reader.GetBoolean(2) && reader.GetBoolean(3);
        var rateLimited = !reader.IsDBNull(4) && reader.GetBoolean(4);
        await reader.DisposeAsync();

        if (status != "invited")
            return (InvitationResendResult.NotPending, null);
        if (!completed)
            return (InvitationResendResult.Incomplete, null);
        if (rateLimited)
            return (InvitationResendResult.RateLimited, null);

        await RecordAuditAsync(connection, transaction, null, actorSubject, "account.invitation_resend",
            "user", userId.ToString(), "requested", correlationId, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return (InvitationResendResult.Requested, email);
    }

    public async Task<AccountListResponse> ListAsync(
        int offset,
        int limit,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        var users = new List<AccountListItemResponse>();
        await using (var command = new NpgsqlCommand(
            """
            SELECT id, name, email, email_verified, status, last_login_at, created_at
            FROM accounts.user_account
            ORDER BY created_at DESC, id
            LIMIT @limit OFFSET @offset
            """, connection))
        {
            command.Parameters.AddWithValue("limit", limit);
            command.Parameters.AddWithValue("offset", offset);
            await using var reader = await command.ExecuteReaderAsync(cancellationToken);
            while (await reader.ReadAsync(cancellationToken))
                users.Add(new(
                    reader.GetGuid(0), reader.GetString(1), reader.GetString(2),
                    reader.GetBoolean(3), reader.GetString(4),
                    reader.IsDBNull(5) ? null : reader.GetFieldValue<DateTimeOffset>(5),
                    reader.GetFieldValue<DateTimeOffset>(6)));
        }

        await using var count = new NpgsqlCommand("SELECT count(*) FROM accounts.user_account", connection);
        var total = (long)(await count.ExecuteScalarAsync(cancellationToken) ?? 0L);
        return new(users, offset, limit, total);
    }

    public async Task<bool> SetDisabledAsync(
        Guid userId,
        bool disabled,
        string actorSubject,
        string correlationId,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var update = new NpgsqlCommand(
            """
            UPDATE accounts.user_account
            SET status = @status
            WHERE id = @id AND status <> @status
            """, connection, transaction);
        update.Parameters.AddWithValue("status", disabled ? "disabled" : "active");
        update.Parameters.AddWithValue("id", userId);
        var changed = await update.ExecuteNonQueryAsync(cancellationToken) == 1;
        if (!changed)
        {
            await transaction.RollbackAsync(cancellationToken);
            return false;
        }

        if (disabled)
        {
            await using var revoke = new NpgsqlCommand(
                """
                INSERT INTO accounts.session_revocation (user_account_id)
                VALUES (@id)
                """, connection, transaction);
            revoke.Parameters.AddWithValue("id", userId);
            await revoke.ExecuteNonQueryAsync(cancellationToken);
        }
        else
        {
            await using var pending = new NpgsqlCommand(
                """
                SELECT EXISTS (
                    SELECT 1
                    FROM accounts.session_revocation
                    WHERE user_account_id = @id AND status = 'pending'
                )
                """, connection, transaction);
            pending.Parameters.AddWithValue("id", userId);
            if ((bool)(await pending.ExecuteScalarAsync(cancellationToken) ?? false))
            {
                await transaction.RollbackAsync(cancellationToken);
                return false;
            }
        }

        await RecordAuditAsync(connection, transaction, null, actorSubject,
            disabled ? "account.disable" : "account.enable",
            "user", userId.ToString(), "succeeded", correlationId, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return true;
    }

    public async Task<bool> HasPendingRevocationsAsync(Guid userId, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT EXISTS (
                SELECT 1
                FROM accounts.session_revocation
                WHERE user_account_id = @id AND status = 'pending'
            )
            """, connection);
        command.Parameters.AddWithValue("id", userId);
        return (bool)(await command.ExecuteScalarAsync(cancellationToken) ?? false);
    }

    public async Task<T> UnderRevocationLockAsync<T>(
        Guid userId,
        Func<CancellationToken, Task<T>> action,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using (var acquire = new NpgsqlCommand(
            "SELECT pg_advisory_lock(hashtextextended(@user_id::text, 730215))", connection))
        {
            acquire.Parameters.AddWithValue("user_id", userId);
            await acquire.ExecuteNonQueryAsync(cancellationToken);
        }

        try
        {
            return await action(cancellationToken);
        }
        finally
        {
            await using var release = new NpgsqlCommand(
                "SELECT pg_advisory_unlock(hashtextextended(@user_id::text, 730215))", connection);
            release.Parameters.AddWithValue("user_id", userId);
            await release.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    public async Task<IReadOnlyList<PendingRevocation>> GetPendingRevocationsAsync(
        int limit,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT id, user_account_id
            FROM accounts.session_revocation
            WHERE status = 'pending' AND next_attempt_at <= clock_timestamp()
            ORDER BY created_at
            LIMIT @limit
            """, connection);
        command.Parameters.AddWithValue("limit", limit);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        var rows = new List<PendingRevocation>();
        while (await reader.ReadAsync(cancellationToken))
            rows.Add(new(reader.GetGuid(0), reader.GetGuid(1)));
        return rows;
    }

    public async Task<bool> IsRevocationPendingForDisabledAccountAsync(
        Guid revocationId,
        Guid userId,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT EXISTS (
                SELECT 1
                FROM accounts.session_revocation r
                JOIN accounts.user_account a ON a.id = r.user_account_id
                WHERE r.id = @revocation_id
                  AND r.user_account_id = @user_id
                  AND r.status = 'pending'
                  AND a.status = 'disabled'
            )
            """, connection);
        command.Parameters.AddWithValue("revocation_id", revocationId);
        command.Parameters.AddWithValue("user_id", userId);
        return (bool)(await command.ExecuteScalarAsync(cancellationToken) ?? false);
    }

    public async Task<long> CountPendingRevocationsAsync(CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            "SELECT count(*) FROM accounts.session_revocation WHERE status = 'pending'",
            connection);
        return (long)(await command.ExecuteScalarAsync(cancellationToken) ?? 0L);
    }

    public async Task CompleteRevocationAsync(Guid id, CancellationToken cancellationToken) =>
        await ExecuteAsync(
            """
            UPDATE accounts.session_revocation
            SET status = 'completed', completed_at = clock_timestamp(), last_error = NULL
            WHERE id = @id AND status = 'pending'
            """, id, cancellationToken);

    public async Task<int> DeleteExpiredAuditRowsAsync(CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            "SELECT accounts.delete_expired_audit_events()", connection);
        return (int)(await command.ExecuteScalarAsync(cancellationToken) ?? 0);
    }

    public async Task FailRevocationAsync(
        Guid id,
        string safeErrorCode,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            UPDATE accounts.session_revocation
            SET attempt_count = attempt_count + 1,
                next_attempt_at = clock_timestamp() +
                    make_interval(secs => LEAST(3600, (2 ^ LEAST(attempt_count, 10))::integer)),
                last_error = @error
            WHERE id = @id AND status = 'pending'
            """, connection);
        command.Parameters.AddWithValue("id", id);
        command.Parameters.AddWithValue("error", safeErrorCode);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public async Task<AccountRecord> BootstrapAsync(
        Auth0UserProfile profile,
        string issuer,
        string actorSubject,
        string correlationId,
        CancellationToken cancellationToken,
        Func<Guid, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using (var insert = new NpgsqlCommand(
            """
            INSERT INTO accounts.user_account
                (name, email, email_verified, status, last_login_at)
            VALUES (@name, @email, @email_verified, 'active', clock_timestamp())
            RETURNING id, name, email, email_verified, status, last_login_at,
                      created_at, invitation_email_sent_at
            """, connection, transaction))
        {
            insert.Parameters.AddWithValue("name", profile.Name);
            insert.Parameters.AddWithValue("email", profile.Email);
            insert.Parameters.AddWithValue("email_verified", profile.EmailVerified);
            await using var reader = await insert.ExecuteReaderAsync(cancellationToken);
            await reader.ReadAsync(cancellationToken);
            var user = ReadAccount(reader);
            await reader.DisposeAsync();

            await using var identity = new NpgsqlCommand(
                """
                INSERT INTO accounts.user_identity (user_account_id, issuer, subject)
                VALUES (@id, @issuer, @subject)
                """, connection, transaction);
            identity.Parameters.AddWithValue("id", user.Id);
            identity.Parameters.AddWithValue("issuer", issuer);
            identity.Parameters.AddWithValue("subject", profile.UserId);
            await identity.ExecuteNonQueryAsync(cancellationToken);
            await RecordAuditAsync(connection, transaction, user.Id, actorSubject,
                "account.bootstrap_admin", "user", user.Id.ToString(), "succeeded",
                correlationId, cancellationToken);
            if (beforeCommit is not null)
                await beforeCommit(user.Id, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return user;
        }
    }

    public async Task<T> UnderAdminBootstrapLockAsync<T>(
        Func<CancellationToken, Task<T>> action,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using (var acquire = new NpgsqlCommand(
            "SELECT pg_advisory_lock(730214995061::bigint)", connection))
            await acquire.ExecuteNonQueryAsync(cancellationToken);
        try
        {
            return await action(cancellationToken);
        }
        finally
        {
            await using var release = new NpgsqlCommand(
                "SELECT pg_advisory_unlock(730214995061::bigint)", connection);
            await release.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    public async Task<bool> HasActiveAccountForIdentityAsync(
        string issuer,
        string subject,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(
            """
            SELECT EXISTS (
                SELECT 1
                FROM accounts.user_identity i
                JOIN accounts.user_account a ON a.id = i.user_account_id
                WHERE i.issuer = @issuer AND i.subject = @subject AND a.status = 'active'
            )
            """, connection);
        command.Parameters.AddWithValue("issuer", issuer);
        command.Parameters.AddWithValue("subject", subject);
        return (bool)(await command.ExecuteScalarAsync(cancellationToken) ?? false);
    }

    public async Task RecordRejectedSyncAsync(
        string issuer,
        string subject,
        string correlationId,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await RecordAuditAsync(connection, null, null, subject,
            "sign_in.sync", "identity", $"{issuer}|{subject}",
            "rejected", correlationId, cancellationToken);
    }

    private async Task ExecuteAsync(string sql, Guid id, CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = new NpgsqlCommand(sql, connection);
        command.Parameters.AddWithValue("id", id);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    private async Task<NpgsqlConnection> OpenAsync(CancellationToken cancellationToken)
    {
        var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(cancellationToken);
        return connection;
    }

    private void Migrate()
    {
        using var connection = new NpgsqlConnection(migrationConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var check = new NpgsqlCommand(
            "SELECT to_regclass('accounts.schema_version') IS NOT NULL", connection, transaction);
        if ((bool)(check.ExecuteScalar() ?? false))
        {
            using var version = new NpgsqlCommand(
                "SELECT version FROM accounts.schema_version WHERE singleton_key = 1",
                connection, transaction);
            var current = version.ExecuteScalar() as int?;
            if (current != CurrentSchemaVersion)
                throw new InvalidOperationException("The accounts schema version is missing or incompatible.");
            transaction.Commit();
            return;
        }

        using var migration = new NpgsqlCommand(ReadMigration(), connection, transaction);
        migration.ExecuteNonQuery();
        transaction.Commit();
    }

    private static string ReadMigration()
    {
        const string resourceName = "Devices.Accounts.Api.Migrations.001_initial.sql";
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(resourceName)
            ?? throw new InvalidOperationException($"Embedded migration {resourceName} is missing.");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }

    private static AccountRecord ReadAccount(NpgsqlDataReader reader) =>
        new(reader.GetGuid(0), reader.GetString(1), reader.GetString(2), reader.GetBoolean(3),
            reader.GetString(4), reader.IsDBNull(5) ? null : reader.GetFieldValue<DateTimeOffset>(5),
            reader.GetFieldValue<DateTimeOffset>(6),
            reader.IsDBNull(7) ? null : reader.GetFieldValue<DateTimeOffset>(7));

    private static async Task RecordAuditAsync(
        NpgsqlConnection connection,
        NpgsqlTransaction? transaction,
        Guid? actorUserId,
        string actorSubject,
        string action,
        string targetType,
        string? targetId,
        string outcome,
        string correlationId,
        CancellationToken cancellationToken)
    {
        await using var command = new NpgsqlCommand(
            """
            INSERT INTO accounts.audit_event
                (actor_user_id, actor_subject, action, target_type, target_id,
                 outcome, correlation_id)
            VALUES (@actor_user_id, @actor_subject, @action, @target_type, @target_id,
                    @outcome, @correlation_id)
            """, connection, transaction);
        command.Parameters.AddWithValue("actor_user_id", (object?)actorUserId ?? DBNull.Value);
        command.Parameters.AddWithValue("actor_subject", actorSubject);
        command.Parameters.AddWithValue("action", action);
        command.Parameters.AddWithValue("target_type", targetType);
        command.Parameters.AddWithValue("target_id", (object?)targetId ?? DBNull.Value);
        command.Parameters.AddWithValue("outcome", outcome);
        command.Parameters.AddWithValue("correlation_id", correlationId);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public sealed record PendingRevocation(Guid Id, Guid UserAccountId);
}
