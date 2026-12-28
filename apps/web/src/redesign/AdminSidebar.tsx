const Icon = ({ name }: { name: string }) => (
  <span className="material-symbols-outlined" aria-hidden="true">
    {name}
  </span>
);

/** Out of the admin. The phone has no sidebar, so there the tab bar holds it. */
export function BackToChat({ compact = false }: { compact?: boolean }) {
  return (
    <a
      href="/chat"
      className={compact ? "admin-back" : "admin-sidebar__nav-item"}
      aria-label={compact ? "Voltar às conversas" : undefined}
      title={compact ? "Voltar às conversas" : undefined}
    >
      <Icon name="arrow_back" />
      {!compact && "Voltar às conversas"}
    </a>
  );
}

/**
 * The admin's sidebar in the redesign (issue #1388): only links that lead
 * somewhere, and no name standing in for a person the page does not know.
 */
export function AdminSidebar() {
  return (
    <aside className="admin-sidebar" aria-label="Nchat" data-testid="admin-sidebar">
      <div className="admin-sidebar__brand">
        <img src="/assets/icononly_transparent.png" alt="" className="admin-sidebar__brand-img" />
        <p className="admin-sidebar__brand-title">Nchat</p>
      </div>
      <nav className="admin-sidebar__nav" aria-label="Navegação">
        <BackToChat />
        <a href="/notifications" className="admin-sidebar__nav-item">
          <Icon name="notifications" />
          Notificações
        </a>
      </nav>
      <p className="admin-sidebar__footer">
        <Icon name="admin_panel_settings" />
        Administração
      </p>
    </aside>
  );
}
