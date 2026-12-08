import React, { createContext, useState, useCallback, useEffect } from 'react';
import {
  registerCustomer,
  loginCustomer,
  verifyCustomerTotp,
  fetchCustomerMe,
  getCustomerToken,
  clearCustomerToken,
} from '../services/customersApi';

// Auth state — ported from the live shop's AuthContext. The user object is built from a REAL customer profile
// returned by the API instead of being invented client-side.
export const AuthContext = createContext();

function toUserProfile(customer) {
  return {
    id: customer.id,
    name: customer.name,
    email: customer.email,
    identifier: customer.email,
    createdAt: customer.createdAt,
  };
}

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(() => {
    try {
      const saved = localStorage.getItem('user');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Two-factor (2026-12-07): a password the API accepted for a
  // 2FA-on account parks its login challenge here instead of a
  // session; the login page renders the code step while this is
  // set, and completeTotpLogin trades it in.
  const [totpChallenge, setTotpChallenge] = useState('');

  useEffect(() => {
    try {
      if (user) localStorage.setItem('user', JSON.stringify(user));
      else localStorage.removeItem('user');
    } catch {
      // Storage unavailable — session just won't persist.
    }
  }, [user]);

  // Real sign-in against POST /api/customers/login. Throws on failure so
  // callers can show the message and stay on the form. For a 2FA-on
  // account the API answers { totpRequired, challenge } instead of
  // a session: the challenge is parked and the promise resolves to
  // { totpRequired: true } so the page can show the code step.
  const login = useCallback(async (identifier, password) => {
    setLoading(true);
    setError('');
    try {
      const data = await loginCustomer(String(identifier || '').trim(), password);
      if (data && data.totpRequired && data.challenge) {
        setTotpChallenge(data.challenge);
        return { totpRequired: true };
      }
      const profile = toUserProfile(data.customer);
      setUser(profile);
      return profile;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }, []);

  // Second step of a 2FA sign-in: trade the parked challenge + a
  // code for the session. A wrong code throws and the challenge
  // stays parked for another try (until it expires server-side).
  const completeTotpLogin = useCallback(
    async (code) => {
      setLoading(true);
      setError('');
      try {
        const data = await verifyCustomerTotp(totpChallenge, code);
        const profile = toUserProfile(data.customer);
        setTotpChallenge('');
        setUser(profile);
        return profile;
      } catch (err) {
        setError(err.message);
        throw err;
      } finally {
        setLoading(false);
      }
    },
    [totpChallenge]
  );

  const cancelTotpLogin = useCallback(() => {
    setTotpChallenge('');
    setError('');
  }, []);

  const logout = useCallback(() => {
    clearCustomerToken();
    setUser(null);
    setError('');
    setTotpChallenge('');
  }, []);

  // Real registration against POST /api/customers/register. Resolves to
  // the new customer's profile — including its real id (the first
  // account ever registered is customer 1). Throws on failure, e.g. a
  // duplicate email (409) or an unreachable API.
  const signup = useCallback(async (name, email, password, turnstileToken) => {
    setLoading(true);
    setError('');
    try {
      const data = await registerCustomer(name, email, password, turnstileToken);
      const profile = toUserProfile(data.customer);
      setUser(profile);
      return profile;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }, []);

  // Validate a restored session once on load: if a customer token is
  // stored, ask the API who it belongs to and refresh the profile. A 401
  // means the token is dead — drop the session. A network failure means
  // the API can't be reached right now; keep the local profile.
  useEffect(() => {
    if (!getCustomerToken()) return undefined;
    let cancelled = false;
    fetchCustomerMe()
      .then((data) => {
        if (!cancelled && data && data.customer) setUser(toUserProfile(data.customer));
      })
      .catch((err) => {
        if (!cancelled && err && err.status === 401) {
          clearCustomerToken();
          setUser(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const value = {
    user,
    loading,
    error,
    login,
    logout,
    signup,
    totpChallenge,
    completeTotpLogin,
    cancelTotpLogin,
    isAuthenticated: !!user,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
