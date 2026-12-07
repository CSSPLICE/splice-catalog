import React from 'react';
import { AdminIcon } from './AdminNavigation';

export default function SidebarFooter() {
  return (
    <div className="splice-admin-sidebar-account" data-css="sidebar-footer">
      <details
        className="splice-admin-account"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary').focus();
          }
        }}
      >
        <summary>
          <AdminIcon name="User" />
          <span className="splice-admin-account-label">
            Admin<span>Account</span>
          </span>
          <AdminIcon name="ChevronUp" size={16} />
        </summary>
        <nav aria-label="Admin account">
          <a href="/profile">Profile</a>
          <a href="/logout">Logout</a>
        </nav>
      </details>
    </div>
  );
}
