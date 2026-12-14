import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import LoginPage from "./LoginPage";

const mockNavigate = vi.fn();
vi.mock("react-router", async () => {
  const actual = await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const mockLogin = vi.fn();
vi.mock("./authApi", () => ({
  login: (...args: unknown[]) => mockLogin(...args),
  oidcLoginUrl: () => "/api/auth/oidc/keycloak/login",
}));

const mockClearTokens = vi.fn();
const mockSetTokens = vi.fn();
const mockIsAuthenticated = vi.fn(() => false);
const mockMarkFreshLogin = vi.fn();
let currentMockNotice: "remote_revocation_unconfirmed" | null = null;
const noticeListeners = new Set<() => void>();
const mockSetLogoutNotice = vi.fn((next: "remote_revocation_unconfirmed" | null) => {
  currentMockNotice = next;
  for (const cb of noticeListeners) cb();
});
vi.mock("../lib/authSession", () => ({
  clearTokens: (...args: unknown[]) => mockClearTokens(...args),
  setTokens: (...args: unknown[]) => mockSetTokens(...args),
  isAuthenticated: () => mockIsAuthenticated(),
  markFreshLogin: (...args: unknown[]) => mockMarkFreshLogin(...args),
  peekLogoutNotice: () => currentMockNotice,
  setLogoutNotice: (next: "remote_revocation_unconfirmed" | null) => mockSetLogoutNotice(next),
  onLogoutNoticeChange: (cb: () => void) => {
    noticeListeners.add(cb);
    return () => noticeListeners.delete(cb);
  },
}));

function renderLogin(
  initialEntries: Array<string | { pathname: string; state: unknown }> = ["/login"],
) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <LoginPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("LoginPage", () => {
  it("renders email and password fields and submit button", () => {
    renderLogin();
    expect(screen.getByLabelText(/e-mail corporativo/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/senha/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /entrar$/i })).toBeInTheDocument();
  });

  it("renders active Keycloak SSO entry", () => {
    renderLogin();
    const ssoLink = screen.getByRole("link", { name: /entrar com keycloak/i });
    expect(ssoLink).toHaveAttribute("href", "/api/auth/oidc/keycloak/login");
  });

  it("renders link to forgot-password page", () => {
    renderLogin();
    expect(screen.getByRole("link", { name: /esqueci minha senha/i })).toHaveAttribute(
      "href",
      "/forgot-password",
    );
  });

  it("calls login API with email and password on submit", async () => {
    mockLogin.mockResolvedValue({
      accessToken: "at",
      refreshToken: "rt",
      tokenType: "Bearer",
      expiresIn: 900,
      user: { id: "u1", email: "a@b.com", displayName: "Alice", mustChangePassword: false },
    });
    renderLogin();
    await userEvent.type(screen.getByLabelText(/e-mail corporativo/i), "a@b.com");
    await userEvent.type(screen.getByLabelText(/senha/i), "pass");
    await userEvent.click(screen.getByRole("button", { name: /entrar$/i }));
    await waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith(
        expect.objectContaining({ email: "a@b.com", password: "pass" }),
      );
    });
  });

  it("stores tokens and navigates to / on success", async () => {
    mockLogin.mockResolvedValue({
      accessToken: "at",
      refreshToken: "rt",
      tokenType: "Bearer",
      expiresIn: 900,
      user: { id: "u1", email: "a@b.com", displayName: "Alice", mustChangePassword: false },
    });
    renderLogin();
    await userEvent.type(screen.getByLabelText(/e-mail corporativo/i), "a@b.com");
    await userEvent.type(screen.getByLabelText(/senha/i), "pass");
    await userEvent.click(screen.getByRole("button", { name: /entrar$/i }));
    await waitFor(() => {
      expect(mockSetTokens).toHaveBeenCalledWith("at");
      expect(mockNavigate).toHaveBeenCalledWith("/", { replace: true });
    });
    // Issue #1123: the chat it lands in learns this was an interactive sign-in —
    // for the destination it navigates to, after the session is installed (the
    // mark is bound to that session and would not match if set before it).
    expect(mockMarkFreshLogin).toHaveBeenCalledTimes(1);
    expect(mockMarkFreshLogin).toHaveBeenCalledWith("/");
    expect(mockSetTokens.mock.invocationCallOrder[0]).toBeLessThan(
      mockMarkFreshLogin.mock.invocationCallOrder[0],
    );
  });

  it("marks the sign-in with the protected destination it returns to", async () => {
    mockLogin.mockResolvedValue({
      accessToken: "at",
      refreshToken: "rt",
      tokenType: "Bearer",
      expiresIn: 900,
      user: { id: "u1", email: "a@b.com", displayName: "Alice", mustChangePassword: false },
    });
    renderLogin([{ pathname: "/login", state: { from: "/call/call-1123" } }]);
    await userEvent.type(screen.getByLabelText(/e-mail corporativo/i), "a@b.com");
    await userEvent.type(screen.getByLabelText(/senha/i), "pass");
    await userEvent.click(screen.getByRole("button", { name: /entrar$/i }));
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/call/call-1123", { replace: true });
    });
    expect(mockMarkFreshLogin).toHaveBeenCalledWith("/call/call-1123");
  });

  it("blocks app navigation when password change is required", async () => {
    mockLogin.mockResolvedValue({
      accessToken: "at",
      refreshToken: "rt",
      tokenType: "Bearer",
      expiresIn: 900,
      user: { id: "u1", email: "a@b.com", displayName: "Alice", mustChangePassword: true },
    });
    renderLogin();
    await userEvent.type(screen.getByLabelText(/e-mail corporativo/i), "a@b.com");
    await userEvent.type(screen.getByLabelText(/senha/i), "temporary-pass");
    await userEvent.click(screen.getByRole("button", { name: /entrar$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/troca de senha obrigatória/i);
    });
    expect(mockClearTokens).toHaveBeenCalled();
    expect(mockSetTokens).not.toHaveBeenCalled();
    expect(mockMarkFreshLogin).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalledWith("/", expect.anything());
  });

  it("shows generic error message on 401 without revealing account status", async () => {
    mockLogin.mockRejectedValue(new ApiRequestError(401, "invalid_credentials", "locked account"));
    renderLogin();
    await userEvent.type(screen.getByLabelText(/e-mail corporativo/i), "x@x.com");
    await userEvent.type(screen.getByLabelText(/senha/i), "wrong");
    await userEvent.click(screen.getByRole("button", { name: /entrar$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/e-mail ou senha inválidos/i);
    expect(screen.getByRole("alert").textContent).not.toMatch(/locked|bloqueado|tentativas/i);
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("shows generic error on network failure", async () => {
    mockLogin.mockRejectedValue(new ApiRequestError(0, "network_error", "Network error"));
    renderLogin();
    await userEvent.type(screen.getByLabelText(/e-mail corporativo/i), "x@x.com");
    await userEvent.type(screen.getByLabelText(/senha/i), "pass");
    await userEvent.click(screen.getByRole("button", { name: /entrar$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/e-mail ou senha inválidos/i);
    });
  });

  it("disables submit button while loading", async () => {
    let rejectLogin: () => void;
    mockLogin.mockReturnValue(
      new Promise<never>((_, reject) => {
        rejectLogin = () => reject(new Error("cancelled"));
      }),
    );
    renderLogin();
    await userEvent.type(screen.getByLabelText(/e-mail corporativo/i), "x@x.com");
    await userEvent.type(screen.getByLabelText(/senha/i), "pass");
    await userEvent.click(screen.getByRole("button", { name: /entrar$/i }));
    expect(screen.getByRole("button", { name: /entrando/i })).toBeDisabled();
    rejectLogin!();
  });
});

describe("guest guard", () => {
  // Navigate uses real MemoryRouter navigation (not the useNavigate mock),
  // so we verify the destination by checking which route renders.
  function renderLoginWithRoutes(
    initialEntries: Array<string | { pathname: string; state: unknown }> = ["/login"],
  ) {
    return render(
      <MemoryRouter initialEntries={initialEntries}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/" element={<div>Home page</div>} />
          <Route path="/chat" element={<div>Chat page</div>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it("redirects already-authenticated user to / when no state.from is set", async () => {
    mockIsAuthenticated.mockReturnValue(true);
    renderLoginWithRoutes();
    await waitFor(() => {
      expect(screen.getByText("Home page")).toBeInTheDocument();
    });
    expect(screen.queryByLabelText(/e-mail corporativo/i)).not.toBeInTheDocument();
  });

  it("redirects already-authenticated user to internal state.from path", async () => {
    mockIsAuthenticated.mockReturnValue(true);
    renderLoginWithRoutes([{ pathname: "/login", state: { from: "/chat" } }]);
    await waitFor(() => {
      expect(screen.getByText("Chat page")).toBeInTheDocument();
    });
  });

  it("rejects external state.from and redirects to /", async () => {
    mockIsAuthenticated.mockReturnValue(true);
    renderLoginWithRoutes([{ pathname: "/login", state: { from: "https://evil.com" } }]);
    await waitFor(() => {
      expect(screen.getByText("Home page")).toBeInTheDocument();
    });
  });

  it("rejects protocol-relative state.from //evil.com and redirects to /", async () => {
    mockIsAuthenticated.mockReturnValue(true);
    renderLoginWithRoutes([{ pathname: "/login", state: { from: "//evil.com" } }]);
    await waitFor(() => {
      expect(screen.getByText("Home page")).toBeInTheDocument();
    });
  });

  it("does not redirect unauthenticated user", () => {
    mockIsAuthenticated.mockReturnValue(false);
    renderLogin();
    expect(screen.getByLabelText(/e-mail corporativo/i)).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    currentMockNotice = null;
  });

  it("shows unconfirmed remote revocation notice and clears it on next sign-in submit", async () => {
    mockIsAuthenticated.mockReturnValue(false);
    currentMockNotice = "remote_revocation_unconfirmed";
    renderLogin();

    expect(screen.getByTestId("logout-unconfirmed-notice")).toHaveTextContent(
      /não foi possível confirmar a revogação no servidor/i,
    );

    mockLogin.mockRejectedValueOnce(new ApiRequestError(401, "invalid_credentials", "bad"));
    await userEvent.type(screen.getByLabelText(/e-mail corporativo/i), "x@x.com");
    await userEvent.type(screen.getByLabelText(/senha/i), "pass");
    await userEvent.click(screen.getByRole("button", { name: /entrar$/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/inválidos/i));
    expect(screen.queryByTestId("logout-unconfirmed-notice")).not.toBeInTheDocument();
  });

  it("displays unconfirmed revocation notice if logout request settles after /login mounts", async () => {
    mockIsAuthenticated.mockReturnValue(false);
    currentMockNotice = null;
    renderLogin();
    expect(screen.queryByTestId("logout-unconfirmed-notice")).not.toBeInTheDocument();

    mockSetLogoutNotice("remote_revocation_unconfirmed");

    await waitFor(() => {
      expect(screen.getByTestId("logout-unconfirmed-notice")).toBeInTheDocument();
    });
  });
});
