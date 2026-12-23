package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/crli-idea/ICTP2P/internal/mesh"
)

func run() error {
	dir := flag.String("data", "/data", "private device directory")
	static := flag.String("peers", "", "offline peer JSON instead of control")
	public := flag.Bool("public", false, "print this node's WireGuard public key and exit")
	lab := flag.Bool("lab-http", false, "allow HTTP only in an isolated test network")
	flag.Parse()
	pub, err := mesh.Identity(*dir)
	if err != nil {
		return err
	}
	if *public {
		fmt.Println(pub)
		return nil
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	id := mesh.Join{ID: os.Getenv("ICTP_DEVICE_ID"), PublicKey: pub}
	origin, token := os.Getenv("ICTP_CONTROL_URL"), os.Getenv("ICTP_DEVICE_TOKEN")
	client := mesh.Client{Origin: origin, Token: token, Device: id, Lab: *lab}
	var s mesh.Snapshot
	if *static != "" {
		if origin != "" || token != "" {
			return errors.New("choose offline peers or control, not both")
		}
		b, err := os.ReadFile(*static)
		if err != nil {
			return err
		}
		if err = json.Unmarshal(b, &s); err != nil {
			return err
		}
		if id.ID == "" {
			id.ID = s.ID
		}
		if len(s.Peers) == 0 {
			return errors.New("no static peers")
		}
		if err = s.Check(id.ID, pub, false); err != nil {
			return err
		}
	} else {
		for attempt := 0; ; attempt++ {
			s, err = client.Join(ctx)
			if err == nil {
				break
			}
			var netErr *url.Error
			if attempt >= 29 || !errors.As(err, &netErr) {
				return err
			}
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(time.Second):
			}
		}
	}
	d, err := mesh.Open(*dir, s.IP)
	if err != nil {
		return err
	}
	defer d.Close()
	if err = d.Apply(s); err != nil {
		return err
	}
	// The parent can start its download listener only after the interface is ready.
	fmt.Println(s.IP)
	if *static != "" {
		<-ctx.Done()
		return nil
	}
	return client.Sync(ctx, s, d.Apply)
}
func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
