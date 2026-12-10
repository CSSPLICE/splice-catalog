import React, { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { AdminIcon } from './AdminNavigation';

export default function TopBar({ toggleSidebar }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const location = useLocation();
  useEffect(() => {
    const sidebar = document.querySelector('[data-css="sidebar"]');
    const sync = () => setSidebarOpen(sidebar?.classList.contains('visible') || false);
    const observer = new MutationObserver(sync);
    if (sidebar) observer.observe(sidebar, { attributes: true, attributeFilter: ['class'] });
    sync();
    return () => observer.disconnect();
  }, []);
  return (
    <>
      {/^\/admin\/?$/.test(location.pathname) && (
        <a className="splice-admin-skip" href="#splice-admin-main">
          Skip to content
        </a>
      )}
      <div className="splice-admin-mobile-navigation">
        <button
          type="button"
          className="splice-admin-menu-button"
          aria-label="Toggle navigation"
          aria-expanded={sidebarOpen}
          onClick={toggleSidebar}
        >
          <AdminIcon name="Menu" size={24} />
        </button>
      </div>
    </>
  );
}
