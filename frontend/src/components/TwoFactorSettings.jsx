import { useEffect, useState } from 'react';
import PasswordField from './PasswordField';

// Two-factor (TOTP) settings — one component, both audiences. The
// caller passes an `api` adapter ({ fetchStatus, setup, activate,
// disable }) from adminApi or customersApi; the conversation is
// identical either way (see functions/api/_lib/twoFactor.js):
//
//   off -> "Turn on" -> setup shows the base32 secret + otpauth
//          link -> entering a live code activates -> the 8 backup
//          codes show ONCE, with an explicit "I've saved them"
//          acknowledgement before they vanish.
//   on  -> status + a disable form that demands the password AND
//          a live code, mirroring the server.
//
// Enrollment is opt-in end to end: this component never enables
// anything on its own, and accounts that never visit it are
// completely unaffected.

export default function TwoFactorSettings({ api, idPrefix = 'totp' }) {
  const [enabled, setEnabled] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [setupData, setSetupData] = useState(null);
  const [code, setCode] = useState('');
  const [backupCodes, setBackupCodes] = useState(null);
  const [password, setPassword] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .fetchStatus()
      .then((data) => {
        if (!cancelled) setEnabled(Boolean(data && data.enabled));
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err.message);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startSetup = async () => {
    setError('');
    setBusy(true);
    try {
      const data = await api.setup();
      setSetupData(data);
      setCode('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const activate = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const data = await api.activate(setupData.secret, code.trim());
      setBackupCodes(Array.isArray(data.backupCodes) ? data.backupCodes : []);
      setSetupData(null);
      setCode('');
      setEnabled(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const disable = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await api.disable(password, disableCode.trim());
      setEnabled(false);
      setPassword('');
      setDisableCode('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (loadError) {
    return <p className="card-sub">{loadError}</p>;
  }
  if (enabled === null) {
    return <p className="card-sub">Loading two-factor settings…</p>;
  }

  // The backup codes' one showing. Nothing else renders until the
  // holder confirms they have them — the server will never show
  // them again.
  if (backupCodes) {
    return (
      <div>
        <div className="notice" role="note">
          <strong>Two-factor is ON.</strong> Save these backup codes
          somewhere safe — each one signs you in once if you lose
          your authenticator. They will not be shown again.
        </div>
        <ul className="backup-codes">
          {backupCodes.map((backupCode) => (
            <li key={backupCode}>
              <code>{backupCode}</code>
            </li>
          ))}
        </ul>
        <button className="btn-green" type="button" onClick={() => setBackupCodes(null)}>
          I&apos;ve saved my backup codes
        </button>
      </div>
    );
  }

  if (enabled) {
    return (
      <div>
        <p className="card-sub">
          <strong>Two-factor is ON</strong> for this account. Signing
          in asks for a code from your authenticator app after your
          password.
        </p>
        <form onSubmit={disable}>
          <PasswordField
            id={`${idPrefix}DisablePassword`}
            label="Password (to turn two-factor off)"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <div className="field">
            <label htmlFor={`${idPrefix}DisableCode`}>Authenticator or backup code</label>
            <input
              id={`${idPrefix}DisableCode`}
              inputMode="text"
              autoComplete="one-time-code"
              value={disableCode}
              onChange={(e) => setDisableCode(e.target.value)}
              required
            />
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Please wait…' : 'Turn off two-factor'}
          </button>
        </form>
      </div>
    );
  }

  if (setupData) {
    return (
      <div>
        <p className="card-sub">
          Add this account to your authenticator app (Google
          Authenticator, Authy, 1Password, …) using the setup key
          below — or open the link on the device that holds the app —
          then enter the 6-digit code it shows to finish.
        </p>
        <div className="field">
          <label>Setup key (enter manually)</label>
          <p className="totp-secret">
            <code>{setupData.secret}</code>
          </p>
        </div>
        <p className="card-sub">
          <a href={setupData.otpauthUri}>Open in authenticator app</a>
        </p>
        <form onSubmit={activate}>
          <div className="field">
            <label htmlFor={`${idPrefix}ActivateCode`}>6-digit code from the app</label>
            <input
              id={`${idPrefix}ActivateCode`}
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
            />
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="btn-green" type="submit" disabled={busy}>
            {busy ? 'Please wait…' : 'Activate two-factor'}
          </button>{' '}
          <button
            className="btn-ghost"
            type="button"
            disabled={busy}
            onClick={() => {
              setSetupData(null);
              setError('');
            }}
          >
            Cancel
          </button>
        </form>
      </div>
    );
  }

  return (
    <div>
      <p className="card-sub">
        Two-factor is <strong>off</strong>. Turn it on and signing in
        will also ask for a one-time code from an authenticator app —
        your password alone will no longer be enough.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="btn" type="button" disabled={busy} onClick={startSetup}>
        {busy ? 'Please wait…' : 'Turn on two-factor'}
      </button>
    </div>
  );
}
