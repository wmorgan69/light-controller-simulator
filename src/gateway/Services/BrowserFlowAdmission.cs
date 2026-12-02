using System.Threading.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;

namespace Devices.Gateway.Services;

public static class BrowserFlowAdmission
{
    public const string Policy = "browser-flow";

    public static void Configure(RateLimiterOptions options)
        => Configure(options, "Peer");

    public static void Configure(RateLimiterOptions options, string? mode)
    {
        options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
        if (mode == "Ingress")
        {
            options.AddPolicy(Policy, _ => RateLimitPartition.GetNoLimiter("ingress"));
            return;
        }
        if (mode != "Peer")
            throw new InvalidOperationException("BrowserFlowAdmission:Mode must be Peer or Ingress.");

        options.AddPolicy(Policy, context =>
            RateLimitPartition.GetFixedWindowLimiter(
                context.Connection.RemoteIpAddress?.MapToIPv6().ToString() ?? "unknown",
                _ => new FixedWindowRateLimiterOptions
                {
                    PermitLimit = 60,
                    Window = TimeSpan.FromMinutes(1),
                    QueueLimit = 0,
                    AutoReplenishment = true
                }));
    }
}
