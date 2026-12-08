import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import TurnstileWidget from '../components/TurnstileWidget';

// Create account — route "/shop/register". Real registration against
// POST /api/customers/register (name, valid email, password ≥ 8 chars;
// duplicate emails get a 409 the API explains). The Turnstile
// widget renders only when a site key is configured
// (lib/turnstile.js); until then this form is unchanged.
export default function Register() {
  const { signup, loading } = useAuth();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileAttempt, setTurnstileAttempt] = useState(0);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    try {
      await signup(name.trim(), email.trim(), password, turnstileToken || undefined);
      navigate('/shop');
    } catch (err) {
      setError(err.message);
    } finally {
      // The submitted Turnstile token is single-use and now spent;
      // bump the attempt so the widget resets and issues a fresh
      // one for the next try (on success we navigate away anyway).
      setTurnstileAttempt((n) => n + 1);
    }
  };

  return (
    <main className="shell">
      <div className="page-head">
        <h1 className="page-title">Create Account</h1>
      </div>
      <form className="form-card" onSubmit={submit}>
        <div className="field">
          <label htmlFor="regName">Full Name</label>
          <input
            id="regName"
            autoComplete="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>
        <div className="field">
          <label htmlFor="regEmail">Email</label>
          <input
            id="regEmail"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </div>
        <div className="field">
          <label htmlFor="regPassword">Password (8+ characters)</label>
          <input
            id="regPassword"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </div>
        <TurnstileWidget onToken={setTurnstileToken} action="register" attempt={turnstileAttempt} />
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="btn-green" type="submit" disabled={loading}>
          {loading ? 'Creating Account…' : 'Create Account'}
        </button>
        <p className="form-switch">
          Already have an account? <Link to="/shop/login">Log in</Link>
        </p>
      </form>
    </main>
  );
}
