public sealed class BuildingCreationCommitUncertainException(Exception innerException)
    : Exception("The building creation commit outcome is uncertain.", innerException);

public static class BuildingRuntimeRegistration
{
    public static BuildingCreationResult ExecuteCatalogCreate(Func<Action, BuildingCreationResult> create)
    {
        var commitStarted = false;
        try
        {
            return create(() => commitStarted = true);
        }
        catch (Exception exception) when (commitStarted)
        {
            throw new BuildingCreationCommitUncertainException(exception);
        }
    }

    public static BuildingCreationResult Create(Func<BuildingCreationResult> create, Action stopApplication)
    {
        try
        {
            return create();
        }
        catch (BuildingCreationCommitUncertainException)
        {
            stopApplication();
            throw;
        }
    }

    public static async Task CompleteAsync(
        Func<CancellationToken, Task> acquireLease,
        Func<bool> register,
        Action stopApplication)
    {
        try
        {
            await acquireLease(CancellationToken.None);
            if (!register())
                throw new InvalidOperationException("The configured runtime building limit has been reached.");
        }
        catch
        {
            stopApplication();
            throw;
        }
    }
}
