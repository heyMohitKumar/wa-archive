"""Extract a multi-file Baileys session into an EMPTY private staging directory."""
import base64
import json
import os
import sys
import tarfile
from pathlib import Path, PurePosixPath


def check_creds(creds):
    def key(value):
        if not isinstance(value, dict) or value.get('type') != 'Buffer':
            return False
        data = value.get('data')
        if isinstance(data, str) and len(data) <= 64:
            raw = base64.b64decode(data, validate=True)
        elif isinstance(data, list) and len(data) == 32:
            raw = bytes(data)
        else:
            return False
        return len(raw) == 32

    # A linked companion can legitimately have registered=false. A QR-only
    # initAuthCreds file, on the other hand, has no paired account identity.
    if not isinstance(creds, dict) or not isinstance((creds.get('me') or {}).get('id'), str) or not creds['me']['id']:
        raise ValueError('no paired identity in creds.json')
    secret = creds.get('advSecretKey')
    if not isinstance(secret, str) or len(secret) > 64 or len(base64.b64decode(secret, validate=True)) != 32:
        raise ValueError('invalid pairing secret in creds.json')
    if not isinstance(creds.get('registrationId'), int):
        raise ValueError('invalid registration ID')
    for pair in (creds.get('noiseKey'), creds.get('signedIdentityKey'), (creds.get('signedPreKey') or {}).get('keyPair')):
        if not isinstance(pair, dict) or not all(key(pair.get(k)) for k in ('private', 'public')):
            raise ValueError('incomplete Signal key material in creds.json')


def extract(archive, dest):
    os.umask(0o077)
    if dest.is_symlink() or dest.stat().st_uid != os.geteuid() or dest.stat().st_mode & 0o077:
        raise ValueError('auth staging directory must be private and owned by the extractor')
    if any(dest.iterdir()):
        raise ValueError('auth staging directory must be empty')
    size = count = 0
    paired = False
    with tarfile.open(archive, 'r|gz') as tar:
        for member in tar:
            parts = PurePosixPath(member.name).parts
            if member.isdir() and parts in ((), ('auth_info',)):
                continue
            if (len(parts) != 2 or parts[0] != 'auth_info' or not member.isfile()
                    or not parts[1].endswith('.json') or '\\' in member.name):
                raise ValueError('unexpected member in auth archive')
            size += member.size
            count += 1
            if member.size > 16 * 1024**2 or size > 512 * 1024**2 or count > 100000:
                raise ValueError('auth archive exceeds size limits')
            with tar.extractfile(member) as source:
                raw = source.read()
            value = json.loads(raw)
            if parts[1] == 'creds.json':
                check_creds(value)
                paired = True
            with (dest / parts[1]).open('xb') as target:
                target.write(raw)
    if not paired:
        raise ValueError('missing auth_info/creds.json')
    print(f'Validated paired auth bundle ({count} JSON files).')


if __name__ == '__main__':
    try:
        extract(sys.argv[1], Path(sys.argv[2]))
    except (OSError, ValueError, TypeError, AttributeError, tarfile.TarError, EOFError) as exc:
        # Do not put keys, token values or account JIDs into logs.
        sys.exit(f'Invalid or incomplete auth_info.tar.gz ({type(exc).__name__}); refusing restore.')
