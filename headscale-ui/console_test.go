package hscontrol

import (
	"testing"
	"time"

	"github.com/juanfont/headscale/hscontrol/types"
	"github.com/stretchr/testify/require"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

func TestConsoleRejection(t *testing.T) {
	app := createTestApp(t, func(cfg *types.Config) {
		cfg.Tuning.RegisterCacheMaxEntries = 1
	})
	defer func() { require.NoError(t, app.state.Close()) }()

	sshID := types.MustAuthID()
	ssh := types.NewSSHCheckAuthRequest(1, 2)
	require.NoError(t, app.state.SetAuthCacheEntry(sshID, ssh))
	require.Error(t, app.state.RejectDevice(sshID))
	require.False(t, ssh.IsFinished())

	machine := key.NewMachine().Public()
	req := tailcfg.RegisterRequest{
		NodeKey:  key.NewNode().Public(),
		Hostinfo: &tailcfg.Hostinfo{Hostname: "laptop", OS: "linux"},
	}
	initial, err := app.handleRegisterInteractive(req, machine)
	require.NoError(t, err)
	list := app.state.PendingDevices()
	require.Len(t, list, 1)
	id := list[0].AuthID
	require.Equal(t, "laptop", list[0].Hostname)
	require.Equal(t, "linux", list[0].OS)
	require.NoError(t, app.state.RejectDevice(id))
	require.Error(t, app.state.RejectDevice(id))
	require.Empty(t, app.state.PendingDevices())
	require.False(t, app.state.DeviceRejected(id, key.NewMachine().Public()))

	for range 2 {
		reply, err := app.waitForFollowup(t.Context(), initial.AuthURL,
			registrationDataFromRequest(req, machine))
		require.NoError(t, err)
		require.NotEmpty(t, reply.Error)
		require.Empty(t, reply.AuthURL)
	}
	require.Empty(t, app.state.PendingDevices())
	next, err := app.handleRegisterInteractive(req, machine)
	require.NoError(t, err)
	require.NotEqual(t, initial.AuthURL, next.AuthURL)
	require.Len(t, app.state.PendingDevices(), 1)
}

func TestConsoleExpiry(t *testing.T) {
	app := createTestApp(t, func(cfg *types.Config) {
		cfg.Tuning.RegisterCacheExpiration = time.Second
	})
	defer func() { require.NoError(t, app.state.Close()) }()
	id := types.MustAuthID()
	entry := types.NewRegisterAuthRequest(&types.RegistrationData{
		MachineKey: key.NewMachine().Public(),
	})
	require.NoError(t, app.state.SetAuthCacheEntry(id, entry))
	list := app.state.PendingDevices()
	require.Len(t, list, 1)
	require.Equal(t, time.Second, list[0].ExpiresAt.Sub(list[0].CreatedAt))
	require.Eventually(t, func() bool {
		return len(app.state.PendingDevices()) == 0
	}, 5*time.Second, 50*time.Millisecond)
	require.Error(t, app.state.RejectDevice(id))
}
