import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiClient } from 'adminjs';
import { AdminIcon, catalogs, quickTools } from './AdminNavigation';

export default function Dashboard() {
  const [counts, setCounts] = useState(null);
  const [bundleWrites, setBundleWrites] = useState(false);
  useEffect(() => {
    let active = true;
    new ApiClient()
      .getDashboard()
      .then(({ data }) => {
        if (active) {
          setCounts(data.counts || {});
          setBundleWrites(data.bundleWrites === true);
        }
      })
      .catch(() => {
        if (active) setCounts({});
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <main id="splice-admin-main" className="splice-admin-dashboard" tabIndex={-1}>
      <section className="splice-admin-hero" aria-labelledby="splice-admin-title">
        <p className="splice-admin-eyebrow">Welcome back, Admin</p>
        <h1 id="splice-admin-title">SPLICE Administration</h1>
        <p>Manage catalogs, ontology, validation jobs, and system resources for the SPLICE portal.</p>
      </section>
      <section className="splice-admin-catalogs" aria-labelledby="splice-admin-catalog-title">
        <div className="splice-admin-section-heading">
          <h2 id="splice-admin-catalog-title">Catalog Management</h2>
          <p>Create, view, and maintain SPLICE catalog records.</p>
        </div>
        <div className="splice-admin-catalog-grid">
          {catalogs.map((catalog) => {
            const bundles = catalog.key === 'bundles';
            const writable = !bundles || bundleWrites;
            const count = counts?.[catalog.key];
            const available = Number.isSafeInteger(count) && count >= 0;
            return (
              <article className="splice-admin-catalog-card" key={catalog.key}>
                <div className="splice-admin-card-heading">
                  <AdminIcon name={catalog.icon} size={32} className="splice-admin-catalog-icon" />
                  <div>
                    <h3>{catalog.title}</h3>
                    <p>{catalog.description}</p>
                  </div>
                </div>
                <div className="splice-admin-card-meta">
                  <span
                    className="splice-admin-count"
                    aria-live="polite"
                    aria-atomic="true"
                    aria-label={`${catalog.title} record count`}
                  >
                    <AdminIcon name="FileText" size={18} />
                    {counts === null
                      ? 'Loading…'
                      : available
                        ? `${count.toLocaleString('en-US')} records`
                        : 'Unavailable'}
                  </span>
                  <span>
                    <AdminIcon name="Search" size={18} />
                    <span>
                      Browse / {writable ? 'Edit / Delete' : <span className="splice-admin-unavailable"><s>Edit / Delete</s> (unavailable)</span>}
                    </span>
                  </span>
                </div>
                <div className="splice-admin-card-actions">
                  {bundles ? (
                    <Link
                      className="splice-admin-button splice-admin-button-outline"
                      to={catalog.href}
                      aria-label="Manage Bundles Catalog"
                    >
                      <AdminIcon name="List" size={18} />
                      Manage Catalog
                    </Link>
                  ) : (
                    <a
                      className="splice-admin-button splice-admin-button-outline"
                      href={catalog.href}
                      aria-label={`Manage ${catalog.title}`}
                    >
                      <AdminIcon name="List" size={18} />
                      Manage Catalog
                      <AdminIcon name="ExternalLink" size={16} className="splice-admin-button-external-icon" />
                    </a>
                  )}
                  {writable && (
                    <Link
                      className="splice-admin-button splice-admin-button-primary"
                      to={`/admin/resources/${catalog.id}/actions/new`}
                      aria-label={`Create new ${catalog.title} record`}
                    >
                      <AdminIcon name="Plus" size={20} />
                      Create New
                    </Link>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>
      <section className="splice-admin-quick-tools" aria-labelledby="splice-admin-tools-title">
        <div className="splice-admin-section-heading">
          <h2 id="splice-admin-tools-title">Quick Tools</h2>
          <p>Access common administrative functions.</p>
        </div>
        <div className="splice-admin-tools-grid">
          {quickTools.map(({ title, description, icon, href, external }) => {
            const Tile = external ? 'a' : Link;
            return (
              <Tile key={title} {...(external ? { href } : { to: href })} className="splice-admin-tool">
                <AdminIcon name={icon} size={28} />
                <span>
                  <h3>{title}</h3>
                  <p>{description}</p>
                </span>
                <AdminIcon name="ChevronRight" />
              </Tile>
            );
          })}
        </div>
      </section>
    </main>
  );
}
