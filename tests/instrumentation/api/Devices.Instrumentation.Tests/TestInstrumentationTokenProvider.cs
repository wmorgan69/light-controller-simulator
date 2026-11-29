public sealed class TestInstrumentationTokenProvider : IInstrumentationM2MTokenProvider
{
    public Task<string> GetTokenAsync(CancellationToken cancellationToken) =>
        Task.FromResult("test-access-token");
}
