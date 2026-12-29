import cors from 'cors';
import { startProvisionalWorker } from './services/ProvisionalUsageService.js';
import { browserUsageSession, usageJson, usagePayloadErrors } from './middleware/liveUsageProtection.js';
import helmet from 'helmet';
import express, { Express } from 'express';
import catalogRoutes from './routes/catalog.js';
import toolsCatalogRoutes from './routes/toolsCatalog.js';
import datasetCatalogRoutes from './routes/datasetCatalog.js';
import { bundlesCatalogEnabled, bundlesPrototypeEnabled, createBundleCatalogRouter } from './routes/bundleCatalog.js';
import aboutRoutes from './routes/about.js';
import searchRoutes from './routes/search.js';
import viewRoutes from './routes/view.js';
import reviewRoutes from './routes/review.js';
import ontologyRoutes from './routes/ontology.js';
import apiRoutes from './routes/api.js';
import usageRoutes from './routes/usage.js';
import usageDashboardRoutes from './routes/usageDashboard.js';
import { ErrorHandler } from './utils/ErrorHandler.js';
import { fileURLToPath } from 'url';
import path from 'path';
import { auth } from 'express-openid-connect';
import * as dotenv from 'dotenv';
import { setup } from './admin-panel/adminjs-setup.js';
import { bundleAdminRoutes } from './admin-panel/bundle-admin-routes.js';
import { AppDataSource } from './db/data-source.js';
import { EventEmitter } from 'events';
import { checkRole, hasRole, roles } from './middleware/middleware.js';

const emitter = new EventEmitter();
export const databaseReady = (async () => {
  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
    emitter.emit('DataSourceInitialized');
    console.log('Database connection initialized successfully!');
  }
  return startProvisionalWorker();
})();

dotenv.config();

const app: Express = express();
app.locals.bundlesPrototypeEnabled = bundlesPrototypeEnabled();
app.locals.bundlesCatalogEnabled = bundlesCatalogEnabled();

// Trust only explicitly configured proxy addresses/subnets, never arbitrary XFF.
if (process.env.LIVE_USAGE_TRUSTED_PROXIES) {
  app.set('trust proxy', process.env.LIVE_USAGE_TRUSTED_PROXIES.split(',').map((v) => v.trim()).filter(Boolean));
}
app.use('/usage', usageJson, usagePayloadErrors);
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

if (process.env.NODE_ENV === 'production') {
  app.use(
    helmet({
      contentSecurityPolicy: false,
    }),
  );
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Serve static files from 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

const oidc_config = {
  authRequired: false,
  auth0Logout: true,
  secret: process.env.SECRET,
  baseURL: process.env.baseURL,
  clientID: process.env.clientID,
  issuerBaseURL: process.env.issuerBaseURL,
};

app.use(auth(oidc_config));

app.use((req, res, next) => {
  res.locals.user = req.oidc?.isAuthenticated() ? req.oidc.user || null : null;
  res.locals.showLoginButton = req.path.startsWith('/instructions') && !req.oidc?.user;
  res.locals.isAdmin = hasRole(req, roles.admin);
  next();
});

app.use(browserUsageSession());
app.use('/', viewRoutes);
app.use('/about', aboutRoutes);
app.use('/catalog', catalogRoutes);
app.use('/toolcatalog', toolsCatalogRoutes);
app.use('/datasetcatalog', datasetCatalogRoutes);
if (app.locals.bundlesCatalogEnabled) app.use('/bundlecatalog', createBundleCatalogRouter());
app.use('/search', searchRoutes);
app.use('/', reviewRoutes);
app.use('/ontology', ontologyRoutes);
app.use('/api', apiRoutes);
app.use('/usage', usageRoutes);
app.use('/admin', usageDashboardRoutes);
app.use('/admin/bundles', bundleAdminRoutes());

emitter.on('DataSourceInitialized', () => {
  console.log('DataSourceInitialized');
});
emitter.on('DataSourceInitialized', () => {
  const adminRouter = setup();
  app.use('/admin', checkRole(roles.admin), adminRouter);
  console.log('admin router registered');
});

app.use(ErrorHandler.handleErrors);

export default app;
