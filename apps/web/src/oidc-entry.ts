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
        element.remove()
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
        // Keep the element available for the bundled client's DOM lookups.
        element.setAttribute('type', 'hidden')
        element.removeAttribute('data-enter')
      },
    })
    .on('#entry_button', {
      element(element) {
        // The game still looks up entry_button to attach its guest login handler.
        element.setAttribute('hidden', '')
        element.setAttribute('style', 'display:none')
        element.after(
          `<button type="submit" form="oidc-entry" class="oob_button_full ns" style="width:100%;border:0">Login with OIDC</button>
          <script>
            document.getElementById('entry_button').addEventListener('click', (event) => {
              event.stopImmediatePropagation()
              const token = localStorage.getItem('tetrio_userToken') || localStorage.getItem('userToken')
              if (!token) return
              fetch('/api/users/me', {
                cache: 'no-store',
                headers: { Authorization: 'Bearer ' + token },
              }).then((response) => {
                if (response.status !== 401) return
                const current = localStorage.getItem('tetrio_userToken') || localStorage.getItem('userToken')
                if (current !== token) return
                for (const key of ['userToken', 'userID', 'username']) {
                  localStorage.removeItem(key)
                  localStorage.removeItem('tetrio_' + key)
                }
                location.reload()
              }).catch(() => {})
            }, true)
          </script>`,
          { html: true },
        )
      },
    })
    .transform(response)
}
