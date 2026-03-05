import { useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import useAuthStore from './store/authStore';
import useSettingsStore from './store/settingsStore';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';

const ProtectedRoute = ({ children }) => {
  const { isAuthenticated, isLoading } = useAuthStore();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-mt5-bg">
        <div className="text-lg font-semibold text-mt5-blue">
          Loading Trade Axis...
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  return children;
};

function App() {
  const checkAuth = useAuthStore((state) => state.checkAuth);
  const theme = useSettingsStore((s) => s.interface.theme);

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  // ✅ Apply theme to <html> element — both data-theme AND class
  useEffect(() => {
    const root = document.documentElement;

    // Set data-theme for CSS variables
    root.setAttribute('data-theme', theme);

    // Also set class for any class-based selectors
    if (theme === 'dark') {
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.classList.add('light');
      root.classList.remove('dark');
    }

    // Update meta theme-color for mobile browser chrome
    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    if (metaThemeColor) {
      metaThemeColor.setAttribute('content', theme === 'dark' ? '#1b1f2a' : '#f6f7fb');
    }
  }, [theme]);

  // ✅ Theme-aware toast styles
  const toastStyle = theme === 'dark'
    ? { background: '#202636', color: '#d7dde8', border: '1px solid #2d3446' }
    : { background: '#ffffff', color: '#0f172a', border: '1px solid #e2e8f0' };

  return (
    <BrowserRouter>
      <Toaster
        position="top-right"
        toastOptions={{
          duration: 3000,
          style: toastStyle,
          success: {
            iconTheme: { primary: '#22c55e', secondary: '#fff' },
          },
          error: {
            iconTheme: { primary: '#ef4444', secondary: '#fff' },
          },
        }}
      />

      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Navigate to="/login" replace />} />
        <Route
          path="/dashboard"
          element={
            <ProtectedRoute>
              <Dashboard />
            </ProtectedRoute>
          }
        />
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;