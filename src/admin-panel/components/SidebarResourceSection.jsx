import React from 'react';
import { NavLink } from 'react-router-dom';
import { useTranslation } from 'adminjs';
import { AdminIcon } from './AdminNavigation';

export default function SidebarResourceSection({ resources }) {
  const { translateLabel } = useTranslation();
  const groups = ['Catalogs', 'Ontology', 'Validation'];
  return (
    <nav className="splice-admin-navigation" aria-label="Administration">
      <NavLink to="/admin" end className="splice-admin-nav-link">
        <AdminIcon name="Home" />
        Dashboard
      </NavLink>
      {groups.map((group) => (
        <section className="splice-admin-nav-section" key={group} aria-label={group}>
          <h2>{group}</h2>
          {resources
            .filter(
              (resource) => resource.navigation?.name === group && resource.navigation?.show !== false && resource.href,
            )
            .map((resource) => (
              <NavLink key={resource.id} to={resource.href} className="splice-admin-nav-link">
                <AdminIcon name={resource.navigation.icon} />
                {translateLabel(resource.name, resource.id)}
              </NavLink>
            ))}
        </section>
      ))}
      <section className="splice-admin-nav-section" aria-label="Quick Links">
        <h2>Quick Links</h2>
        <a className="splice-admin-nav-link" href="/admin/usage-statistics">
          <AdminIcon name="BarChart2" />
          Usage Statistics
        </a>
        <a className="splice-admin-nav-link" href="/">
          <AdminIcon name="ExternalLink" />
          Return to SPLICE Portal
        </a>
      </section>
    </nav>
  );
}
