# core/email_templates.py
# One branded layout for every transactional email that's "a sentence or
# two and a button" (magic link, verify email, reset password). Returns both
# parts — plain text for clients that don't render HTML, HTML for the rest.
#
# Email HTML rules this follows: table layout, inline styles only, no web
# fonts or external images (blocked by default in many clients), a light
# card so it reads the same in clients that don't support dark mode.

from html import escape

BRAND      = "CarModz AI"
ACCENT     = "#FF6B00"
INK        = "#111111"
MUTED      = "#6B6B6B"
BACKGROUND = "#F4F4F5"


def action_email(*, preheader: str, heading: str, paragraphs: list[str],
                 button_label: str, url: str, footnote: str) -> tuple[str, str]:
    """Returns (text, html)."""
    text = "\n\n".join([heading, *paragraphs, f"{button_label}: {url}", footnote, f"— {BRAND}"])

    paras_html = "".join(
        f'<p style="margin:0 0 16px;font-size:16px;line-height:24px;color:{INK};">{escape(p)}</p>'
        for p in paragraphs
    )
    safe_url = escape(url, quote=True)
    html = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<title>{escape(heading)}</title>
</head>
<body style="margin:0;padding:0;background:{BACKGROUND};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">{escape(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:{BACKGROUND};">
  <tr><td align="center" style="padding:32px 16px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
      <tr><td style="padding:0 4px 16px;font-size:18px;font-weight:800;letter-spacing:-0.2px;color:{INK};">
        CarModz<span style="color:{ACCENT};">&nbsp;AI</span>
      </td></tr>
      <tr><td style="background:#FFFFFF;border-radius:16px;padding:32px 28px;border-top:4px solid {ACCENT};">
        <h1 style="margin:0 0 16px;font-size:24px;line-height:30px;font-weight:800;color:{INK};">{escape(heading)}</h1>
        {paras_html}
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;">
          <tr><td style="border-radius:12px;background:{ACCENT};">
            <a href="{safe_url}" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:700;color:#000000;text-decoration:none;border-radius:12px;">{escape(button_label)}</a>
          </td></tr>
        </table>
        <p style="margin:0 0 8px;font-size:13px;line-height:20px;color:{MUTED};">{escape(footnote)}</p>
        <p style="margin:0;font-size:12px;line-height:18px;color:{MUTED};word-break:break-all;">
          Button not working? Paste this into your browser:<br><a href="{safe_url}" style="color:{MUTED};">{safe_url}</a>
        </p>
      </td></tr>
      <tr><td style="padding:16px 4px 0;font-size:12px;line-height:18px;color:{MUTED};">
        {BRAND} · Build plans for your car, staged and priced.
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>"""
    return text, html
