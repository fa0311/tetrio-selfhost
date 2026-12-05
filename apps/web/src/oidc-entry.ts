import type { OidcOptions } from '@tetrio-selfhost/compatible-api'

export function readOidcOptions(env: NodeJS.ProcessEnv): OidcOptions | undefined {
  const {
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: clientId,
    OIDC_CLIENT_SECRET: clientSecret,
    OIDC_REDIRECT_URI: redirectUri,
    OIDC_TOKEN_ENDPOINT_AUTH_METHOD: tokenEndpointAuthMethod,
  } = env
  if (
    [issuer, clientId, clientSecret, redirectUri, tokenEndpointAuthMethod].every(
      (value) => value === undefined,
    )
  )
    return
  if (!issuer || !clientId || !redirectUri)
    throw new Error('Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_REDIRECT_URI together')
  if (
    tokenEndpointAuthMethod !== undefined &&
    tokenEndpointAuthMethod !== 'client_secret_basic' &&
    tokenEndpointAuthMethod !== 'client_secret_post'
  )
    throw new Error('Invalid OIDC_TOKEN_ENDPOINT_AUTH_METHOD')
  return { issuer, clientId, clientSecret, redirectUri, tokenEndpointAuthMethod }
}

export function withOidcEntry(response: Response) {
  return new HTMLRewriter()
    .on('#entry_form > p:not(.modal_also)', {
      element(element) {
        element.setInnerContent(
          '<label for="entry_username">Enter your email address to sign in</label>',
          { html: true },
        )
      },
    })
    .on('#entry_form > form', {
      element(element) {
        element.setAttribute('id', 'oidc-entry')
        element.setAttribute('method', 'post')
        element.setAttribute('action', '/api/oidc/start')
      },
    })
    .on('#entry_username', {
      element(element) {
        element.setAttribute('type', 'email')
        element.setAttribute('placeholder', 'EMAIL ADDRESS')
        element.setAttribute('autocomplete', 'email')
        element.setAttribute('maxlength', '254')
        element.setAttribute('required', '')
        element.setAttribute('name', 'email')
        element.removeAttribute('class')
        element.removeAttribute('data-enter')
      },
    })
    .on('#entry_button', {
      element(element) {
        // The game still looks up entry_button to attach its guest login handler.
        element.setAttribute('hidden', '')
        element.setAttribute('style', 'display:none')
        element.after(
          '<button type="submit" form="oidc-entry" class="oob_button_full ns" style="width:100%;border:0">JOIN</button>',
          { html: true },
        )
      },
    })
    .transform(response)
}
