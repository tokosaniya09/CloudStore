import React, { useState, useEffect } from 'react';
import { onAuthStateChanged, signOut as firebaseSignOut } from 'firebase/auth';
import { Navbar } from './components/Navbar.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { FolderTree } from './components/FolderTree.tsx';
import { FileExplorer } from './components/FileExplorer.tsx';
import { ChunkedUploader } from './components/ChunkedUploader.tsx';
import { VersionHistoryModal } from './components/VersionHistoryModal.tsx';
import { SharingModal } from './components/SharingModal.tsx';
import { FilePreviewModal } from './components/FilePreviewModal.tsx';
import { OrgManager } from './components/OrgManager.tsx';
import { AnalyticsDashboard } from './components/AnalyticsDashboard.tsx';
import { AuditLogViewer } from './components/AuditLogViewer.tsx';
import { AuthModal } from './components/AuthModal.tsx';

import { User, Organization, Folder, FileItem, NavigationTab } from './types/index.ts';
import { ApiRequestError, apiClient } from './api/client.ts';
import { auth } from './lib/firebase.ts';

export default function App() {
  const [activeUser, setActiveUser] = useState<User | null>(null);
  const [showAuthModal, setShowAuthModal] = useState<boolean>(false);
  const [authLoading, setAuthLoading] = useState(true);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileRetry, setProfileRetry] = useState(0);

  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<string>('org-101');

  const [folders, setFolders] = useState<Folder[]>([]);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<NavigationTab>('drive');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [showFolderModal, setShowFolderModal] = useState<boolean>(false);

  // Modals
  const [versionModalFile, setVersionModalFile] = useState<FileItem | null>(null);
  const [sharingModalFile, setSharingModalFile] = useState<FileItem | null>(null);
  const [previewModalFile, setPreviewModalFile] = useState<FileItem | null>(null);

  useEffect(() => {
    let isMounted = true;
    let authChangeId = 0;

    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      const currentAuthChangeId = ++authChangeId;
      const isCurrent = () => isMounted && currentAuthChangeId === authChangeId;
      setAuthLoading(true);
      setProfileError(null);

      if (!firebaseUser) {
        setActiveUser(null);
        setOrgs([]);
        setFolders([]);
        setFiles([]);
        setShowAuthModal(true);
        setAuthLoading(false);
        return;
      }

      setShowAuthModal(false);
      try {
        const provisioned = await apiClient.provisionCurrentUser(firebaseUser.uid);
        if (!isCurrent()) return;
        const profile = provisioned.user;
        setActiveUser(profile);

        try {
          const orgList = await apiClient.getOrgs();
          if (!isCurrent()) return;
          setOrgs(orgList);
          const userOrg = orgList.find((org) => org.id === profile.personalOrganizationId)
            || orgList.find((org) => org.ownerId === profile.id) || orgList[0];
          if (userOrg) setActiveOrgId(userOrg.id);
        } catch (error) {
          console.error('Failed loading organizations:', error);
        }
      } catch (error) {
        if (!isCurrent()) return;
        setActiveUser(null);
        setProfileError(error instanceof ApiRequestError && error.status === 409
          ? `CloudStore provisioning found inconsistent account records: ${error.message}`
          : error instanceof ApiRequestError && error.status === 400
            ? `CloudStore could not provision this Firebase account: ${error.message}`
            : error instanceof Error
              ? `CloudStore provisioning failed: ${error.message}`
              : 'CloudStore provisioning failed. Please try again.');
      } finally {
        if (isCurrent()) setAuthLoading(false);
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [profileRetry]);

  useEffect(() => {
    if (activeOrgId && activeUser) {
      fetchOrgData();
    }
  }, [activeOrgId, activeUser]);

  const fetchOrgData = async () => {
    try {
      const [fldList, fileList, oList] = await Promise.all([
        apiClient.getFolders(activeOrgId),
        apiClient.searchFiles(activeOrgId, ''),
        apiClient.getOrgs(),
      ]);
      setFolders(fldList);
      setFiles(fileList);
      setOrgs(oList);
    } catch (err) {
      console.error('Failed fetching org items:', err);
    }
  };

  const handleSignOut = async () => {
    try {
      await firebaseSignOut(auth);
    } catch (error) {
      console.error('Failed signing out:', error);
    }
  };

  const handleOrgChange = (oId: string) => {
    setActiveOrgId(oId);
    setActiveFolderId(null);
  };

  const handleCreateFolderClick = () => {
    setActiveTab('drive');
    setShowFolderModal(true);
  };

  const handleFileUploadClick = () => {
    setActiveTab('uploader');
  };

  const activeOrg = orgs.find((o) => o.id === activeOrgId);
  const isDriveView = ['drive', 'shared', 'recent', 'starred', 'trash', 'explorer'].includes(activeTab);

  if (authLoading) {
    return (
      <div className="h-screen flex items-center justify-center bg-[#f8f9fa] text-sm text-gray-600">
        Checking your Firebase session and CloudStore profile…
      </div>
    );
  }

  if (auth.currentUser && !activeUser) {
    return (
      <div className="h-screen flex items-center justify-center bg-[#f8f9fa] p-6">
        <div className="max-w-lg rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-sm">
          <h1 className="text-xl font-bold text-gray-900">CloudStore profile unavailable</h1>
          <p className="mt-3 text-sm text-gray-600">{profileError || 'Your Firebase account is signed in, but its CloudStore profile could not be loaded.'}</p>
          <div className="mt-6 flex justify-center gap-3">
            <button
              onClick={() => setProfileRetry((attempt) => attempt + 1)}
              className="rounded-xl bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700"
            >
              Try again
            </button>
            <button
              onClick={handleSignOut}
              className="rounded-xl border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen bg-[#f8f9fa] text-gray-800 font-sans flex flex-col antialiased overflow-hidden">
      {/* Top Navbar */}
      <Navbar
        activeUser={activeUser}
        onSignOut={handleSignOut}
        onOpenAuthModal={() => setShowAuthModal(true)}
        orgs={orgs}
        activeOrgId={activeOrgId}
        onOrgChange={handleOrgChange}
        activeOrg={activeOrg}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />

      <div className="flex flex-1 w-full max-w-[1800px] mx-auto overflow-hidden">
        {/* Left Sidebar */}
        <Sidebar
          activeTab={activeTab}
          onTabChange={setActiveTab}
          onNewFolderClick={handleCreateFolderClick}
          onUploadClick={handleFileUploadClick}
          activeOrg={activeOrg}
          activeUser={activeUser}
        />

        {/* Main Workspace Canvas */}
        <main className="flex-1 p-4 md:p-6 min-w-0 overflow-y-auto h-full">
          {isDriveView && (
            <div className="flex flex-col gap-6 w-full">
              {/* Directory Navigation Tree */}
              <div className="w-full">
                <FolderTree
                  folders={folders}
                  activeFolderId={activeFolderId}
                  onSelectFolder={setActiveFolderId}
                  activeOrgId={activeOrgId}
                  onFolderChange={fetchOrgData}
                  showCreateModal={showFolderModal}
                  onCloseCreateModal={() => setShowFolderModal(false)}
                />
              </div>

              {/* File Explorer */}
              <div className="w-full">
                <FileExplorer
                  files={files}
                  folders={folders}
                  activeOrgId={activeOrgId}
                  activeFolderId={activeFolderId}
                  onSelectFolder={setActiveFolderId}
                  onRefresh={fetchOrgData}
                  onOpenVersions={(file) => setVersionModalFile(file)}
                  onOpenSharing={(file) => setSharingModalFile(file)}
                  onOpenFile={(file) => setPreviewModalFile(file)}
                  onNewFolderClick={() => setShowFolderModal(true)}
                  searchQuery={searchQuery}
                  activeTab={activeTab}
                  onTabChange={setActiveTab}
                />
              </div>
            </div>
          )}

          {activeTab === 'uploader' && (
            <div className="max-w-4xl mx-auto py-2">
              <ChunkedUploader
                activeOrgId={activeOrgId}
                activeFolderId={activeFolderId}
                onUploadSuccess={() => {
                  fetchOrgData();
                  setActiveTab('drive');
                }}
              />
            </div>
          )}

          {activeTab === 'orgs' && (
            <OrgManager
              activeOrgId={activeOrgId}
              orgs={orgs}
              onRefresh={fetchOrgData}
            />
          )}

          {activeTab === 'analytics' && <AnalyticsDashboard activeOrgId={activeOrgId} />}

          {activeTab === 'audit' && <AuditLogViewer />}
        </main>
      </div>

      {/* Firebase Authentication Modal */}
      <AuthModal
        isOpen={showAuthModal}
        onClose={() => setShowAuthModal(false)}
      />

      {/* File Version History Modal */}
      <VersionHistoryModal
        file={versionModalFile}
        onClose={() => setVersionModalFile(null)}
        onPreviewVersion={(versionedFile) => {
          setPreviewModalFile(versionedFile);
          setVersionModalFile(null);
        }}
        onVersionRolledBack={fetchOrgData}
      />

      {/* File Access & Public Sharing Modal */}
      <SharingModal
        file={sharingModalFile}
        onClose={() => setSharingModalFile(null)}
      />

      {/* File Preview Modal */}
      <FilePreviewModal
        file={previewModalFile}
        onClose={() => setPreviewModalFile(null)}
      />
    </div>
  );
}
