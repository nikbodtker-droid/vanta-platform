import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { AppProvider } from './context/AppContext';
import { BackendProvider } from './context/BackendContext';
import { GeoVerificationProvider } from './context/GeoVerificationContext';
import { Layout } from './components/Layout';
import { HeadToHeadPage } from './pages/HeadToHeadPage';
import { WatchLivePage } from './pages/WatchLivePage';
import { TournamentsPage } from './pages/TournamentsPage';
import { TournamentDetailPage } from './pages/TournamentDetailPage';
import { MyMatchesPage } from './pages/MyMatchesPage';
import { MatchRoomPage } from './pages/MatchRoomPage';
import { WalletPage } from './pages/WalletPage';
import { ReferPage } from './pages/ReferPage';
import { RulesPage } from './pages/RulesPage';
import { PrivacyPolicyPage, TermsOfServicePage } from './pages/LegalPage';
import { ChatPage } from './pages/ChatPage';
import { PlayerProfilePage } from './pages/PlayerProfilePage';
import { WinReceiptPage } from './pages/WinReceiptPage';
import { AdminPage } from './pages/AdminPage';
import { BackendMatchRoomPage } from './components/BackendMatchRoomPage';

/**
 * Send the home path to /play but keep the query string and hash. OAuth returns
 * carry the session in the URL hash (e.g. #access_token=...), and supabase-js
 * must still see it after the redirect to read the session.
 */
function PlayRedirect() {
  const location = useLocation();
  return <Navigate to={{ pathname: '/play', search: location.search, hash: location.hash }} replace />;
}

// Creator Partner promo links: vanta.gg/c/CREATORNAME opens Refer & Earn with the
// creator code prefilled so a signed-in player can link their account in one click.
function CreatorCodeRedirect() {
  const { code } = useParams();
  return <Navigate to={{ pathname: '/refer', search: `?c=${encodeURIComponent(code ?? '')}` }} replace />;
}

export default function App() {
  return (
    <AppProvider>
      <BackendProvider>
        <BrowserRouter>
          <GeoVerificationProvider>
            <Routes>
            <Route element={<Layout />}>
              <Route path="/" element={<PlayRedirect />} />
              <Route path="/play" element={<HeadToHeadPage />} />
              <Route path="/watch" element={<WatchLivePage />} />
              <Route path="/tournaments" element={<TournamentsPage />} />
              <Route path="/tournaments/:id" element={<TournamentDetailPage />} />
              <Route path="/matches" element={<MyMatchesPage />} />
              <Route path="/matches/:id" element={<MatchRoomPage />} />
              <Route path="/live-match/:id" element={<BackendMatchRoomPage />} />
              <Route path="/chat" element={<ChatPage />} />
              <Route path="/wallet" element={<WalletPage />} />
              <Route path="/profile" element={<PlayerProfilePage />} />
              <Route path="/player/:username" element={<PlayerProfilePage />} />
              <Route path="/refer" element={<ReferPage />} />
              <Route path="/receipt/:matchId" element={<WinReceiptPage />} />
              <Route path="/c/:code" element={<CreatorCodeRedirect />} />
              <Route path="/rules" element={<RulesPage />} />
              <Route path="/privacy" element={<PrivacyPolicyPage />} />
              <Route path="/terms" element={<TermsOfServicePage />} />
              <Route path="/admin" element={<AdminPage />} />
              <Route path="*" element={<PlayRedirect />} />
            </Route>
            </Routes>
          </GeoVerificationProvider>
        </BrowserRouter>
      </BackendProvider>
    </AppProvider>
  );
}
