import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import '@fontsource/jetbrains-mono/700.css';
import './styles/base.css';
import './styles/h2h.css';
import './styles/h2h-setup.css';
import './styles/arena.css';
import './styles/wallet.css';
import './styles/responsive.css';
import './styles/admin.css';
import './styles/monetization.css';
import './styles/creator-program.css';
import './styles/matchrules.css';
import './styles/matchstream.css';
import './styles/rulebook.css';
import './styles/compliance.css';
import './styles/chat.css';
import './styles/treasury.css';
import './styles/team-match.css';
import './styles/watch.css';
import './styles/watchLive.css';
import './styles/stream-sandbox.css';
import './styles/vision-sandbox.css';
import './styles/ai-worker.css';
import './styles/aiDisputes.css';
import './styles/game-mapper.css';
import './styles/backend.css';
import './styles/blindSubmission.css';
// Esports visual system: loaded last so its layout, typography and palette
// layers sit on top of the legacy component sheets. Text/logic are untouched.
import './styles/esports.css';
import './styles/supportHub.css';
import './styles/finalPolish.css';
import './styles/profile.css';
import './styles/launch-readiness.css';
import App from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
