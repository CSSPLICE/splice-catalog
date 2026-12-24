import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import ResourceShow from './ResourceShow';
import { ResourceState } from './ResourcePresentation';
import { groupProperties } from './contentProperties';
import { BundleContains, BundleParents } from './BundleMemberships';
import { BundleFindings } from './BundleForm';
import { bundleFindingsPath, bundleRequest } from './bundleAdmin';

const schema = [
  { id: 'basic', title: 'Bundle details', fields: ['id', 'title', 'persistentID', 'type', 'platform_name', 'url'] },
  { id: 'description', title: 'Description', fields: ['description'] },
  {
    id: 'metadata',
    title: 'Metadata',
    fields: ['license', 'author', 'institution', 'keywords', 'features', 'programming_language', 'natural_language'],
  },
];

export default function BundleShow(props) {
  const { record, resource } = props;
  const [graph, setGraph] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let active = true;
    setGraph(null);
    setError(null);
    bundleRequest(`/${record.id}`)
      .then((data) => {
        if (active) setGraph(data);
      })
      .catch((error) => {
        if (active) setError(error.message);
      });
    return () => {
      active = false;
    };
  }, [record.id]);

  const groups = [
    ...groupProperties(resource.showProperties, schema),
    { id: 'contains', title: 'Contains' },
    { id: 'parents', title: 'Appears in' },
    { id: 'findings', title: 'Current validation findings' },
  ];
  const renderSection = ({ id }) => {
    if (!['contains', 'parents', 'findings'].includes(id)) return undefined;
    if (!graph) return <ResourceState error={Boolean(error)}>{error || 'Loading Bundle details…'}</ResourceState>;
    if (id === 'findings') {
      if (!graph.findings) return <ResourceState error>Validation findings are unavailable.</ResourceState>;
      if (!graph.findings.length) return <ResourceState>No current validation findings.</ResourceState>;
      return <BundleFindings findings={graph.findings} />;
    }
    return id === 'contains' ? (
      <BundleContains entries={graph.contains} />
    ) : (
      <BundleParents parents={graph.appearsIn} />
    );
  };
  return (
    <ResourceShow
      {...props}
      title={record.params.title || `Bundle #${record.id}`}
      description="Bundle metadata and immediate relationships."
      groups={groups}
      left={['basic', 'description', 'metadata', 'additional']}
      right={['contains', 'parents', 'findings']}
      renderSection={renderSection}
      links={
        <Link
          className="splice-admin-button splice-admin-button-outline"
          to={bundleFindingsPath(record.params.persistentID)}
        >
          View validation findings
        </Link>
      }
    />
  );
}
