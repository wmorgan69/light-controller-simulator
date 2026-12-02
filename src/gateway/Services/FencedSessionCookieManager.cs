using Microsoft.AspNetCore.Authentication.Cookies;

namespace Devices.Gateway.Services;

public sealed class FencedSessionCookieManager(ICookieManager inner) : ICookieManager
{
    public static readonly object SuppressRenewalItem = new();

    public string? GetRequestCookie(HttpContext context, string key) => inner.GetRequestCookie(context, key);

    public void AppendResponseCookie(HttpContext context, string key, string? value, CookieOptions options)
    {
        if (!context.Items.ContainsKey(SuppressRenewalItem))
            inner.AppendResponseCookie(context, key, value, options);
    }

    public void DeleteCookie(HttpContext context, string key, CookieOptions options) =>
        inner.DeleteCookie(context, key, options);
}
