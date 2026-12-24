import { EventSubscriber, type EntitySubscriberInterface, type InsertEvent } from 'typeorm';
import { slc_item_catalog } from './entities/SLCItemCatalog.js';
import { BundleContentReconciliation } from './entities/BundleContentReconciliation.js';

@EventSubscriber()
export class ContentInsertSubscriber implements EntitySubscriberInterface<slc_item_catalog> {
  listenTo() {
    return slc_item_catalog;
  }

  async afterInsert({ entity, manager }: InsertEvent<slc_item_catalog>) {
    if (typeof entity?.persistentID === 'string') {
      await manager.insert(BundleContentReconciliation, { persistentID: entity.persistentID });
    }
  }
}
