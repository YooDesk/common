import { viewerTransport, product, capability } from './access.js';
import { viewerDiagnostics } from './diagnostics.js';

viewerDiagnostics({ ready: viewerTransport, product, capability });
