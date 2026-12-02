using Devices.Security;

public sealed class BuildingMembershipAccessResolver(BuildingMembershipStore memberships)
    : IBuildingAccessResolver
{
    public Task<BuildingRole?> GetRoleAsync(
        Guid buildingId,
        Guid userAccountId,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.FromResult(memberships.FindRole(buildingId, userAccountId));
    }
}

/// <summary>Building summary visible to a user with an active building membership.</summary>
public sealed record AuthorizedBuilding(
    Guid Id,
    string Name,
    double? Latitude,
    double? Longitude,
    string Role,
    string DetailsRevision,
    int FloorCount);

/// <summary>Local role assigned to the caller for one building.</summary>
public sealed record BuildingAccessResponse(string Role);
