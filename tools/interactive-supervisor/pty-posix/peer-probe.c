/* Credentials are queried from a real socketpair. Only the local UID provider
 * changes in this fixture; no process identity or OS permission is changed. */
#include "relay.h"
#include <assert.h>
#include <stdio.h>
#include <unistd.h>
#include <sys/socket.h>
static uid_t expected_uid;
static uid_t fixture_uid(void) { return expected_uid; }
#define geteuid fixture_uid
#include "platform.c"
#undef geteuid
int main(void) {
    int sockets[2];assert(socketpair(AF_UNIX,SOCK_STREAM,0,sockets)==0);
    uid_t actual=geteuid();expected_uid=actual;assert(peer_same_uid(sockets[0]));
    expected_uid=actual==0?1:0;assert(!peer_same_uid(sockets[0]));
    expected_uid=actual;close(sockets[0]);assert(!peer_same_uid(sockets[0]));close(sockets[1]);
    puts("real peer credentials: same UID accepted, other UID and lookup failure refused");return 0;
}
