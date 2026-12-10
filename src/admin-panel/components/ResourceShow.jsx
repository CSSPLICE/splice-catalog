import React, { useEffect, useState } from 'react';
import { useTranslation } from 'adminjs';
import { RecordDetailsCard, ResourcePage } from './ResourcePresentation';
import { useLocation, useNavigate } from 'react-router-dom';
import useNativeDeletion, { NativeDeletionContext } from './useNativeDeletion';
import NativeDeletePresentation from './NativeDeletePresentation';
import { nativeDeletionPresentation } from './nativeDeletionPresentation';
import ResourceRecordActions from './ResourceRecordActions';
import ContentRecordValue from './ContentRecordValue';
import ContentDescription from './ContentDescription';
import { showPropertyLabel } from './contentProperties';

const icons = {
  basic: 'FileText',
  description: 'AlignLeft',
  metadata: 'Tag',
  technical: 'Settings',
  licensing: 'Award',
  additional: 'Layers',
  collection: 'Users',
  research: 'BookOpen',
  processing: 'Activity',
  findings: 'AlertTriangle',
  job: 'CheckSquare',
};

export default function ResourceShow({
  resource,
  action,
  record,
  groups,
  title,
  description,
  left,
  right,
  renderValue,
  renderSection,
  links,
}) {
  const location = useLocation(),
    navigate = useNavigate();
  const deletion = useNativeDeletion(resource, () =>
    navigate(`/admin/resources/${encodeURIComponent(resource.id)}${location.search}`),
  );
  const nativeDeletion = nativeDeletionPresentation(resource.id);
  const { translateProperty } = useTranslation();
  const [wide, setWide] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 1101px)').matches,
  );
  useEffect(() => {
    const query = window.matchMedia('(min-width: 1101px)');
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const card = (group) => {
    const description = group.id === 'description';
    const section = renderSection?.(group);
    return (
      <RecordDetailsCard
        key={group.id}
        title={group.title}
        icon={icons[group.id]}
        details={!description && section === undefined}
        data-section={group.id}
      >
        {section === undefined
          ? group.properties.map((property) =>
              description ? (
                <div
                  key={property.propertyPath}
                  className="splice-content-description"
                  data-property={property.propertyPath}
                  data-testid={`property-show-${property.propertyPath}`}
                >
                  <ContentDescription>
                    {renderValue ? renderValue(property) : <ContentRecordValue {...{ property, resource, record }} />}
                  </ContentDescription>
                </div>
              ) : (
                <div
                  key={property.propertyPath}
                  data-property={property.propertyPath}
                  data-testid={`property-show-${property.propertyPath}`}
                >
                  <dt>{showPropertyLabel(translateProperty(property.label, resource.id))}</dt>
                  <dd>
                    {renderValue ? renderValue(property) : <ContentRecordValue {...{ property, resource, record }} />}
                  </dd>
                </div>
              ),
            )
          : section}
      </RecordDetailsCard>
    );
  };
  const ordered = (ids) => ids.flatMap((id) => groups.filter((group) => group.id === id));
  return (
    <NativeDeletionContext.Provider value={nativeDeletion ? deletion : null}>
      <div className="splice-content-record-page">
        <ResourcePage
          resource={resource}
          action={action}
          title={title}
          description={description}
          actions={<ResourceRecordActions {...{ resource, record, action }} />}
        >
          {links}
          <div className="splice-content-details-grid" data-layout={wide && right?.length ? 'columns' : 'single'}>
            {wide && right?.length ? (
              <>
                <div className="splice-content-card-stack" data-column="left">
                  {ordered(left).map(card)}
                </div>
                <div className="splice-content-card-stack" data-column="right">
                  {ordered(right).map(card)}
                </div>
              </>
            ) : (
              groups.map(card)
            )}
          </div>
          {nativeDeletion && <NativeDeletePresentation resource={resource} deletion={deletion} />}
        </ResourcePage>
      </div>
    </NativeDeletionContext.Provider>
  );
}
