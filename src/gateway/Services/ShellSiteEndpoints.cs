namespace Devices.Gateway.Services;

public static class ShellSiteEndpoints
{
    public static WebApplication MapShellSite(this WebApplication app)
    {
        app.MapGet("/users", (IWebHostEnvironment environment) =>
                Results.File(
                    environment.WebRootFileProvider.GetFileInfo("index.html").CreateReadStream(),
                    "text/html; charset=utf-8"))
            .AllowAnonymous()
            .WithName("UserManagementSite");
        return app;
    }
}
