"""Initialize a new private console, before enabling its HTTPS vhost."""
import hashlib
import json
import os
import secrets
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import build_opener, HTTPCookieProcessor, ProxyHandler, Request


def digest(password):
    # EasyTier's browser client sends an MD5 digest to the login API.
    return hashlib.md5(password.encode()).hexdigest()


class Console:
    def __init__(self, base='http://127.0.0.1:11211'):
        self.base = base
        self.client = build_opener(ProxyHandler({}), HTTPCookieProcessor())

    def api(self, path, method='GET', **fields):
        req = Request(self.base + '/api/v1/' + path, method=method,
                      data=json.dumps(fields).encode() if fields else None,
                      headers={'Content-Type': 'application/json'})
        with self.client.open(req, timeout=10) as resp:
            return json.load(resp)

    def login(self, name, password):
        self.api('auth/login', 'POST', username=name, password=digest(password))
        self.api('auth/check_login_status')
        return self


def initialize():
    os.umask(0o077)
    marker = Path('initialized')
    if marker.exists():
        return
    for name in ('user', 'admin'):
        path = Path(name + '-password')
        if not path.exists():
            with path.open('x') as f:
                f.write(secrets.token_urlsafe(24) + '\n')
        password = path.read_text().strip()
        try:
            session = Console().login(name, name)
        except HTTPError as exc:
            if exc.code != 401:
                raise
        else:
            session.api('auth/password', 'PUT', new_password=digest(password))
        Console().login(name, password).api('auth/logout')
        print(name, 'password updated and verified')
    marker.touch()
    Path('user-password').unlink(missing_ok=True)


if __name__ == '__main__':
    initialize()
